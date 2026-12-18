import Database from "./lib/database/index.js";
import path from "path";
import fs from "fs/promises";
import fsSync from "fs";
import zlib from "zlib";
import { pipeline } from "stream/promises";
import config from "./lib/config.js";
import crypto from "crypto"
import Cas from "./lib/cas.js";
import Rdf from "./lib/ld.js";
import Directory from "./lib/directory.js";
import acl from "./lib/acl.js";
import { getLogger, setLogLevel } from "./lib/logger.js";
import { createContext, CaskFSContext } from "./lib/context.js";
import AutoPathBucket from "./lib/auto-path/bucket.js";
import AutoPathPartition from "./lib/auto-path/partition.js";
import Transfer from "./lib/transfer.js";
import lineage from "./lib/lineage.js";
import { MissingResourceError, AclAccessError, DuplicateFileError, HashNotFoundError } from "./lib/errors.js";

// Rotated audit_log archive filenames, e.g. audit_log_2026_07.jsonl.gz - also doubles as the
// validation regex for a caller-supplied filename (list/get/delete), so it can't be used to
// escape the archive directory (no '/', no '..').
const AUDIT_ARCHIVE_NAME_RE = /^audit_log_\d{4}_\d{2}\.jsonl\.gz$/;

class CaskFs {

  constructor(opts={}) {
    this.opts = opts;

    this.dbClient = new Database({
      client: opts.dbClient,
      type: opts.dbType || config.database.client,
      pool: !!opts.dbPool
    });
    this.isPooled = !!opts.dbPool;

    // override config options with opts
    if( opts.rootDir ) {
      config.rootDir = opts.rootDir;
    }
    if( opts.postgres ) {
      config.postgres = {...config.postgres, ...opts.postgres};
    }
    if( opts.database ) {
      config.database = {...config.database, ...opts.database};
    }
    if( opts.cloudStorage ) {
      config.cloudStorage = {...config.cloudStorage, ...opts.cloudStorage};
    }

    this.rootDir = config.rootDir;
    this.schema = config.database.schema;
    this.schemaPrefix = config.schemaPrefix;

    this.logger = getLogger('caskfs');

    this.CaskFSContext = CaskFSContext;

    this.cas = new Cas({dbClient: this.dbClient});
    this.rdf = new Rdf({
      dbClient: this.dbClient,
      cas: this.cas
    });
    this.directory = new Directory({
      dbClient: this.dbClient,
      acl: acl
    });

    this.autoPath = {
      bucket: new AutoPathBucket({dbClient: this.dbClient, schema: this.schema}),
      partition: new AutoPathPartition({dbClient: this.dbClient, schema: this.schema})
    };

    this.acl = acl;

    this.transfer = new Transfer({
      dbClient: this.dbClient,
      cas: this.cas,
      directory: this.directory,
      rdf: this.rdf,
      acl: this.acl,
      autoPath: this.autoPath,
      schema: this.schema
    });

    this.setLogLevel = setLogLevel;
    if( opts.logLevel ) {
      setLogLevel(opts.logLevel);
    }
  }

  /**
   * @method exists
   * @description Check if a file exists in the CASKFS.
   *
   * @param {Object|CaskFsContext} context context or object with file property
   * @param {String} context.filePath file path to check
   *
   * @returns {Boolean} true if the file exists, false otherwise
   */
  async exists(context) {
    context = createContext(context, this.dbClient);
    await this.canReadFile(context);

    if( context.file === true) {
      return this.dbClient.fileExists(context.data.filePath);
    }
    return this.dbClient.pathExists(context.data.filePath);
  }

  /**
   * @method write
   * @description Write a file to the CASKFS. Can write from a Buffer, Readable Stream, hash value or file path.
   *
   * @param {CaskFSContext|Object} context file context to write to in the CASKFS
   * @param {String} context.filePath path to the file to write to in the CASKFS
   * @param {String} context.readPath path to a file to read from
   * @param {Stream} context.readStream readable stream to read from
   * @param {String} context.hash existing hash value of a file already in the CASKFS to reference
   * @param {Buffer} context.data data Buffer to write to the CASKFS
   * @param {Boolean} context.replace if true, replace existing file at filePath. Default is false (error if exists)
   * @param {Boolean} context.softDelete if true, perform a soft delete replacing the file in db but leaving hash value
   *                                  on disk even if no other references exist. Default: false
   * @param {String} context.mimeType MIME type of the file being written. Default is auto-detected from file extension.
   * @param {String} context.contentType same as mimeType, for compatibility with other systems
   * @param {String} context.bucket GCS bucket to use if using GCS storage backend
   * @param {Array} context.partitionKeys array of partition keys to associate with the file
   * @param {Object} context.git git metadata object with repo, branch, commit properties
   *
   * @returns {Object} result object with copied (boolean) and fileId (string)
   */
  async write(context) {
    context = createContext(context, this.dbClient);

    if( !context.data.filePath ) {
      throw new Error('FileContext with file path is required');
    }
    let filePath = context.data.filePath;

    await this.canWriteFile(context);

    // open single connection to postgres and start a transaction
    
    let dbClient;
    if( this.isPooled ) {
      dbClient = await this.dbClient.getPoolClient();
    } else {
      dbClient = new Database({
        type: context.data.dbType || config.database.client
      });
      await dbClient.connect();
    }

    context.update({
      dbClient,
      metadata: context.data.metadata || {},
      fileExists: false,
      primaryDigest: config.digests[0],
      actions : {
        replacedFile : false,
        detectedLd : false,
        fileInsert : false,
        hashUpdated : false,
        updatedMetadata : false,
        parsedLinkedData : false,
        fileCopiedToCas : false,
        deletedOldHashFile : false
      }
    });
    let metadata = context.data.metadata;

    //any operations that fail should rollback the transaction and delete the temp file
    try {
      await dbClient.query('BEGIN');

      // we have some hangs, this is partially a debugging step to see if we can catch them
      // however, setting lock and statement timeouts is also a good idea to prevent
      await dbClient.query(`SET lock_timeout TO '${config.postgres.lockTimeout}s'`);
      await dbClient.query(`SET statement_timeout TO '${config.postgres.statementTimeout}s'`);

      // wait to acquire an advisory lock for the file path to prevent multiple concurrent writes to the same file path.
      // this will automatically release when the transaction is committed or rolled back, so we don't have to worry about manually releasing it.
      let lockKey = this._lockKeyFromString(filePath);
      await dbClient.query(`SELECT pg_advisory_xact_lock($1)`, [lockKey]);

      context.update({
        fileExists: await dbClient.fileExists(filePath)
      });

      // currently we are opting in to replacing existing files
      if( context.data.replace === true && context.data.fileExists ) {
        this.logger.info(`Starting replacement of existing file`, context.logSignal);
        context.update({
          file: await this.metadata(context)
        });
        context.data.actions.replacedFile = true;
      } else if( context.data.replace !== true && context.data.fileExists ) {
        throw new DuplicateFileError(filePath);
      }

      // stage the write to get the hash value and write the temp file
      await this.cas.stageWrite(context);


      // attempt to get mime type
      // if passed in, use that, otherwise try to detect from file extension
      metadata.mimeType = metadata.mimeType || context.data.mimeType || context.data.contentType;
      if( !metadata.mimeType ) {
        this.logger.debug('Attempting to auto-detect mime type, not specified in options', context.logSignal);
        metadata.mimeType = this.rdf.detectMimeType(filePath, {readPath: context.data.readPath});
      }

      // determine resource type based on mime type or file extension
      metadata.resourceType = this.rdf.detectResourceType(metadata.mimeType, filePath, context.data.readPath);
      if( metadata.resourceType === 'rdf' ) {
        this.logger.debug('Detected RDF file based on mime type or file extension', context.logSignal);
        context.data.actions.detectedLd = true;
      } else {
        this.logger.debug('Detected generic file based on mime type or file extension', context.logSignal);
      }

      // parse out file parts
      let fileParts = path.parse(filePath);

      // create all directories in the path if they do not exist
      // and get the directory ID of the target directory
      let directoryId = await this.directory.mkdir(fileParts.dir, {dbClient});

      // write the file record
      if( !context.data.fileExists ) {
        this.logger.info('Inserting new file record into CASKFS', context.logSignal);
        
        // build partition keys and bucket from both path and opts
        let autoPathKeys = await this.getAutoPathValues(context);

        let bucket = null;
        if( config.cloudStorage.enabled ) {
          bucket = context.data.bucket || autoPathKeys.bucket?.value || config.cloudStorage.defaultBucket;
        }

        // add git metadata if provided
        this._applyGitPatch(context.data.git, metadata);

        await dbClient.insertFile({
          directoryId,
          filePath, 
          hash: context.data.stagedFile.digests[context.data.primaryDigest], 
          metadata, 
          bucket,
          digests: context.data.stagedFile.digests,
          size: context.data.stagedFile.size,
          user: context.data.requestor
        });

        context.update({
          file: await this.metadata(context)
        });

        context.data.file.partitionKeys = await this._setPartitionKeys({
          fileId: context.data.file.file_id,
          autoPathKeys: autoPathKeys.partition,
          manualKeys: context.data.partitionKeys,
          dbClient
        });

        context.data.actions.fileInsert = true;
        context.data.actions.updatedMetadata = true;
      } else if( context.data.file.hash_value !== context.data.stagedFile.hash_value ) {
        this.logger.info('Updating existing file record with new hash value', context.logSignal);
        await dbClient.updateFile({
          directoryId,
          filePath,
          hash: context.data.stagedFile.hash_value,
          metadata,
          digests: context.data.stagedFile.digests,
          size: context.data.stagedFile.size,
          user: context.data.requestor
        });
        context.data.actions.hashUpdated = true;

      } else {
        this.logger.info('File exists with same hash value, checking for metadata updates', context.logSignal);

        let {updated} = await this.patchMetadata(
          context, 
          {onlyOnChange: true}
        );
        context.update({
          file: await this.metadata(context),
          replacedFile: context.file
        });
        context.data.actions.updatedMetadata = updated;
      }

      // now add the layer3 RDF triples for the file
      // if its an RDF file parse and add the file contents triples as well
      // TODO: if the hash exists but the file does not, we just need to copy the file-
      // specific relation table entries from another file with the same hash rather
      // than re-parsing all the RDF
      if( !context.data.fileExists ) {
        this.logger.info('Inserting RDF triples for file', context.logSignal);
        let readFile = context.data.stagedFile.tmpFile;

        let {fileQuads, caskQuads} = await this.rdf.reharvestFile(
          context.data.file.file_id,
          {dbClient, filepath: readFile}
        );
        context.data.fileQuads = fileQuads;
        context.data.caskQuads = caskQuads;
        context.data.actions.parsedLinkedData = true;

      } else {
        this.logger.info('File already exists, skipping RDF processing', context.logSignal);
      }

      // finalize the write to move the temp file to its final location
      let copied = await this.cas.finalizeWrite(
        context.data.stagedFile.tmpFile, 
        context.data.stagedFile.hashFile,
        context.data.fileQuads,
        {bucket: metadata.bucket, dbClient}
      );
      context.update({copied});
      context.data.actions.fileCopiedToCas = copied;

      // only audit a real state change - a rerun that dedup'd against identical content
      // didn't actually change anything. The metadata-only-update branch above already
      // audits itself via patchMetadata()'s own logAudit call, so it's deliberately excluded
      // here to avoid double-counting.
      if( context.data.actions.fileInsert || context.data.actions.hashUpdated ) {
        await this.logAudit(context, {
          operation: 'file.write',
          resourceType: 'file',
          resourceId: context.data.file?.file_id,
          resourcePath: filePath,
          details: {
            hash: context.data.stagedFile?.hash_value,
            size: context.data.stagedFile?.size,
            replaced: !!context.data.actions.replacedFile
          }
        });
      }

      // finally commit the transaction
      await dbClient.query('COMMIT');
    } catch (err) {
      // if any error, rollback the transaction and delete the temp file
      await dbClient.query('ROLLBACK');

      context.update({error: err});
      this.logger.error('Error writing file, rolling back transaction',
        {error: err.message, stack: err.stack, ...context.logSignal}
      );

      if( context?.stagedFile?.tmpFile ) {
        await this.cas.abortWrite(context.stagedFile.tmpFile);
      }

      // close or releasethe pg client socket connection
      if( this.isPooled ) {
        dbClient.release();
      } else {
        await dbClient.end();
      }

      return context;
    }

    this.logger.info(`File write complete: ${filePath}`, {copied: context.data.copied}, context.logSignal);

    // if we replaced an existing file, and the hash value is no longer referenced, delete it
    // this function will only delete the hash file if no other references exist
    if( context.data.copied && context.data.softDelete !== true && context.data.replacedFile ) {
      this.logger.info(`Checking for unreferenced hash value to delete: ${context.data.replacedFile.hash_value}`, context.logSignal);
      let deleteResp = await this.cas.delete(context.data.replacedFile.hash_value);
      context.data.actions.deletedOldHashFile = deleteResp.fileDeleted;
    }

    // close or releasethe pg client socket connection
    if( this.isPooled ) {
      dbClient.release();
    } else {
      await dbClient.end();
    }

    return context;
  }

  _lockKeyFromString(str) {
    const hash = crypto
      .createHash("sha256")
      .update(str)
      .digest();

    // Take first 8 bytes as signed 64-bit BigInt
    return hash.readBigInt64BE(0);
  }

  /**
   * @method sync
   * @description Attempt to optimistically write a list of files to the CaskFS.
   * Each file must have a filePath and hash value. If the hash value does not 
   * exist in the CaskFS, it will be reported in the doesNotExist array.
   *
   * @param {Object|CaskFSContext} context context or object with requestor property
   * @param {String} context.requestor user name of the requestor
   * @param {Object} opts
   * @param {Boolean} opts.replace if true, replace existing file at filePath. Default is false (error if exists)
   * @param {Array} opts.files array of files to sync, each with filePath and hash properties.  Files can have
   *                          optional partitionKeys (array), bucket (string), mimeType (string), metadata (object)
   * @returns {Promise<Object>} result object with success, errors, and doesNotExist arrays
   */
  async sync(context, opts={}) {
    context = createContext(context, this.dbClient);

    let files = opts.files;
    let replace = opts.replace || false;

    if( files.length > config.sync.maxFilesPerBatch ) {
      throw new Error(`Too many files to sync in a single batch, max is ${config.sync.maxFilesPerBatch}`);
    }

    if( !files || !Array.isArray(files) || files.length === 0 ) {
      this.logger.warn('No files to sync', context.logSignal);
      return context;
    }

    let fileInserts = [];
    let metadataUpdates = [];
    let noChanges = [];
    let errors = [];
    let doesNotExist = [];
    let wContext;

    for( let file of files ) {
      // allow filePath to be derived from filename + directory if not provided, 
      // for convenience when used with transfer export format
      if( !file.filePath && file.filename && file.directory ) {
        file.filePath = path.join(file.directory, file.filename);
      }

      if( !file.filePath || !file.hash ) {
        errors.push({file, error: new Error('filePath and hash are required')});
        continue;
      }

      // set the global replace for sync
      file.replace = replace;
      file.requestor = context.data.requestor;
      file.ip = context.data.ip;
      file.corkTraceId = context.data.corkTraceId;

      try {
        wContext = createContext(file, context.data.dbClient || this.dbClient);
        await this.write(wContext);

        if( wContext.data.error && wContext.data.error instanceof HashNotFoundError ) {
          doesNotExist.push(file.filePath);
        } else if( wContext.data.actions.fileInsert ) {
          fileInserts.push(file.filePath);
        } else if( wContext.data.actions.updatedMetadata ) {
          metadataUpdates.push(file.filePath);
        } else {
          noChanges.push(file.filePath);
        }
      } catch (error) {
        errors.push({file, error});
      }
    }

    return {fileInserts, metadataUpdates, noChanges, errors, doesNotExist};
  }

  /**
   * @method patchMetadata
   * @description Update the metadata and/or partition keys for a file in the CASKFS.
   *
   * @param {Object|CaskFSContext} context context or object with filePath property
   * @param {String} context.filePath file path to update
   * @param {Object} context.metadata metadata object to merge with existing metadata
   * @param {String|Array} context.partitionKeys partition key or array of partition keys to add
   * @param {Object} opts options object
   * @param {Boolean} opts.onlyOnChange if true, only update if metadata or partition keys are different than existing. Default: false
   *
   * @returns {Promise<Object>} updated metadata object
   */
  async patchMetadata(context, opts={}) {
    context = createContext(context, this.dbClient);

    if( !context.data.filePath ) {
      throw new Error('Context with filePath is required');
    }

    let dbClient = context.data.dbClient || this.dbClient;
    let filePath = context.data.filePath;

    await this.canWriteFile(context);

    let autoPathKeys = await this.getAutoPathValues(context);
    let keySet = [...autoPathKeys.partition.map(pk => pk.value), ...(context.data.partitionKeys || [])]
      .filter(v => v !== undefined && v !== null);

    let currentMetadata = await this.metadata(context);

    if( opts.onlyOnChange ) {
      let currentPartitionKeys = currentMetadata.partition_keys;
      delete currentMetadata.partition_keys;

      // strip git- properties from current metadata for comparison
      for( let key of config.git.metadataProperties ) {
        delete currentMetadata[`git-${key}`];
      }

      if( JSON.stringify(currentMetadata.metadata) === JSON.stringify(context.data.metadata) &&
          this._arrayEquals(currentPartitionKeys, keySet) ) {
        this.logger.info('No changes to metadata or partition keys, skipping update', context.logSignal);
        return {metadata: currentMetadata, updated: false};
      }
    }

    // now apply any git metadata patches after checking for changes
    this._applyGitPatch(context.data.git, context.data.metadata);

    this.logger.info('Updating existing file metadata', context.logSignal);
    await dbClient.updateFileMetadata(filePath, context.data);
    await this._setPartitionKeys({
      fileId: currentMetadata.file_id,
      autoPathKeys: autoPathKeys.partition,
      manualKeys: context.data.partitionKeys,
      dbClient
    });

    await this.logAudit(context, {
      operation: 'file.patch_metadata',
      resourceType: 'file',
      resourceId: currentMetadata.file_id,
      resourcePath: filePath,
      details: { partitionKeys: keySet }
    });

    return {
      metadata: await this.metadata(context),
      updated: true
    };
  }

  /**
   * @method partitionKeyDetail
   * @description Get the partition keys applied to a file, split into manually-assigned
   * keys and auto-path-derived keys. Intended for editing UIs that need to distinguish
   * editable (manual) partition keys from read-only auto-path keys; kept separate from
   * metadata() so that call can stay lean.
   *
   * @param {Object|CaskFSContext} context context or object with filePath property
   * @param {String} context.filePath file path to look up
   * @param {Object} context.requestor user name of the requestor
   *
   * @returns {Promise<Object>} object with `manual` (array of key strings) and `auto`
   * (array of {name, value} objects) properties
   */
  async partitionKeyDetail(context) {
    context = createContext(context, this.dbClient);
    let dbClient = context.data.dbClient || this.dbClient;

    let metadata = await this.metadata(context);
    let rows = await dbClient.getFilePartitionKeyDetail(metadata.file_id);

    let manual = [];
    let auto = [];
    for( let row of rows ) {
      if( row.auto_path_name ) {
        auto.push({name: row.auto_path_name, value: row.value});
      } else {
        manual.push(row.value);
      }
    }

    return {manual, auto};
  }

  /**
   * @method _setPartitionKeys
   * @description Internal method to set partition keys for a file. Will clear existing keys first.
   * This assumes you have the complete list of new keys, both from the auto-path parser and any
   * user specified keys via context.
   *
   * @param {Object} opts
   * @param {String} opts.fileId
   * @param {Array} opts.autoPathKeys array of auto-path partition key objects with name and value properties.  
   *                                  result of getAutoPathValues().partition
   * @param {Array} opts.manualKeys array of user specified partition key strings
   * @param {DatabaseClient} opts.dbClient
   * 
   * @returns {Promise<Array>} array of partition keys
   */
  async _setPartitionKeys(opts={}) {
    const { fileId, autoPathKeys, manualKeys, dbClient } = opts;
    if( !fileId || !dbClient ) {
      throw new Error('fileId and dbClient are required');
    }

    const keySet = new Set();

    await dbClient.clearFilePartitionKeys(fileId);

    // add any provided user specified partition keys
    if( manualKeys ) {
      for( let pk of manualKeys ) {
        await dbClient.addPartitionKeyToFile(fileId, pk);
        keySet.add(pk);
      }
    }

    // add any auto-path partition keys
    if( autoPathKeys ) {
      for( let pk of autoPathKeys ) {
        await dbClient.addPartitionKeyToFile(fileId, pk.value, pk.name);
        keySet.add(pk.value);
      }
    }
    
    return Array.from(keySet);
  }

  /**
   * @method metadata
   * @description Get the metadata for a file in the CaskFS.
   *
   * @param {Object|CaskFSContext} context context or object with filePath property
   * @param {String} context.filePath file path to get metadata for
   * @param {Object} context.requestor user name of the requestor
   * @param {Boolean} context.stats if true, include additional stats (rdfLinks, rdfNodes) in the metadata
   *
   * @returns {Promise<Object>} metadata object
   */
  async metadata(context) {
    context = createContext(context, this.dbClient);
    let dbClient = context.data.dbClient;

    await this.canReadFile(context);

    let fileParts = path.parse(context.data.filePath);

    let res = await dbClient.query(`
      SELECT * FROM ${this.schema}.file_view WHERE directory = $1 AND filename = $2
    `, [fileParts.dir, fileParts.base]);

    if( res.rows.length === 0 ) {
      throw new MissingResourceError('File', context.data.filePath);
    }

    let data = res.rows[0];
    data.fullPath = this.cas.diskPath(data.hash_value);

    if( !data.partition_keys ) {
      data.partition_keys = [];
    }

    if( context.stats ) {
      res = await dbClient.query(`
        SELECT COUNT(*) AS count FROM ${this.schema}.rdf_link WHERE file_id = $1
      `, [data.file_id]);
      data.rdfLinks = parseInt(res.rows[0].count);

      res = await dbClient.query(`
        SELECT COUNT(*) AS count FROM ${this.schema}.rdf_node WHERE file_id = $1
      `, [data.file_id]);
      data.rdfNodes = parseInt(res.rows[0].count);
    }

    return data;
  }

  /**
   * @method read
   * @description Read a file contents from the CASKFS. Can return as a stream or buffer.
   *
   * @param {Object|CaskFSContext} context context or object with filePath property
   * @param {String} context.filePath file path to read
   * @param {Object} context.requestor user name of the requestor
   * @param {Object} opts options object
   * @param {Boolean} opts.stream if true, return a stream. If false, return a Promise to content. Default: false
   * @param {String} opts.encoding encoding to use when reading the file. Default: null (buffer)
   * @param {Number} [opts.start] - First byte offset for partial reads (inclusive). Only applies when stream=true.
   * @param {Number} [opts.end] - Last byte offset for partial reads (inclusive). Only applies when stream=true.
   *
   * @returns {Promise<Buffer>|Stream} file contents as a Buffer or Stream
   */
  async read(context, opts={}) {
    context = createContext(context, this.dbClient);
    await this.canReadFile(context);

    let fileParts = path.parse(context.data.filePath);
    let res = await this.dbClient.query(`
      SELECT hash_value FROM ${this.schema}.file_view WHERE directory = $1 AND filename = $2
    `, [fileParts.dir, fileParts.base]);

    if( res.rows.length === 0 ) {
      throw new MissingResourceError('File', context.data.filePath);
    }

    let hash = res.rows[0].hash_value;

    return this.cas.read(hash, opts);
  }

  /**
   * @method relationships
   * @description Get the RDF relationships for a file in the CaskFS.
   * 
   * @param {Object|CaskFSContext} context
   * @param {String} context.filePath file path to get relationships for
   * @param {Object} context.requestor user name of the requestor
   *  
   * @returns 
   */
  async relationships(context={}) {
    context = createContext(context, this.dbClient);

    await this.canReadFile(context);

    let dbClient = context.data.dbClient;

    if( acl.enabled && context.data.requestor !== undefined && context.data.requestor !== null ) {
      context.data.userId = await acl.getUserId({
        user: context.data.requestor,
        dbClient
      });
    }

    let metadata = await this.metadata(context);
    return this.rdf.relationships(metadata, context.data);
  }

  /**
   * @method ls
   * @description List files in the CASKFS. Can filter by directory, partition keys, or hash value.
   *
   * @param {Object|CaskFSContext} context query options
   * @param {String} context.directory directory to list
   * @param {Object} context.query text to filter directory and file names
   * @param {Object} context.limit pagination limit options
   * @param {Object} context.offset pagination offset options
   * @param {Object} context.checkDirectoryExists Throws an error if the directory does not exist.
   *
   * @returns {Object} result object with query and files array
   */
  async ls(context={}) {
    context = createContext(context, this.dbClient);

    if( !context.data.directory ) {
      throw new Error('Directory is required');
    }

    if( context.data.directory !== '/' && context.data.directory.endsWith('/') ) {
      context.update({
        directory: context.data.directory.slice(0, -1)
      });
    }

    await this.checkPermissions(context, {permission: 'read'})

    if ( context.data.checkDirectoryExists && context.data.directory ) {
      await this.directory.get(context);
    }

    if( !context.data.limit ) context.update({limit: 100});
    if( !context.data.offset ) context.update({offset: 0});

    let combinedLimit = context.data.limit;
    let combinedOffset = context.data.offset;

    let childDirs = await this.directory.getChildren(context);

    let fileQueryLimit = context.data.limit - childDirs.results.length;
    if( fileQueryLimit < 0 ) fileQueryLimit = 0;

    // adjust offset for files if offset exceeds child directories
    let fileQueryOffset = context.data.offset;
    if( childDirs.totalCount < context.data.offset ) {
      fileQueryOffset = fileQueryOffset - childDirs.totalCount;
    }

    let childFiles = await context.data.dbClient.getChildFiles(
      context.data.directory,
      {
        limit: fileQueryLimit,
        offset: fileQueryOffset,
        query: context.data.query
      }
    )

    return {
      files : childFiles.results,
      directories: childDirs.results,
      totalCount: childDirs.totalCount + childFiles.totalCount,
      limit: combinedLimit,
      offset: combinedOffset,
      fileRange : {
        limit: fileQueryLimit,
        offset: fileQueryOffset
      }
    }
  }

  async stats(opts={}) {
    const context = createContext(opts, this.dbClient);
    await this.allowAdminAction(context);

    context.setDbClientIfNotSet(this.dbClient);
    const dbClient = context.data.dbClient;

    const stats = await dbClient.query(`SELECT * from ${this.schema}.stats`);
    const diskUsage = await dbClient.query(`SELECT * from ${this.schema}.disk_usage`);
    const pgTableSizes = await dbClient.query(`SELECT * from ${this.schema}.pg_disk_usage`);

    return {
      ...stats.rows[0],
      diskUsage: diskUsage.rows[0],
      pgTableSizes: pgTableSizes.rows
    };
  }

  /**
   * @method _auditArchiveDir
   * @description Absolute path to the on-disk directory where rotated audit_log partitions
   * are archived - <rootDir>/audit, mirroring the CAS layer's <rootDir>/cas convention
   * (see Cas#rootSubPath in src/lib/cas.js).
   * @returns {String}
   */
  _auditArchiveDir() {
    return path.join(config.rootDir, 'audit');
  }

  /**
   * @method _findRotatableAuditPartitions
   * @description List audit_log partition table names entirely older than cutoff.
   * @param {Database} dbClient
   * @param {Date} cutoff - a partition covering a month strictly before this is rotatable
   * @returns {Promise<Array<String>>} partition table names, oldest first
   */
  async _findRotatableAuditPartitions(dbClient, cutoff) {
    const res = await dbClient.query(`
      SELECT c.relname
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_class p ON p.oid = i.inhparent
      JOIN pg_namespace n ON n.oid = p.relnamespace
      WHERE n.nspname = $1 AND p.relname = 'audit_log'
      ORDER BY c.relname
    `, [this.schema]);

    return res.rows
      .map(r => r.relname)
      .filter(name => {
        const m = name.match(/^audit_log_(\d{4})_(\d{2})$/);
        if( !m ) return false;
        const partitionMonth = new Date(parseInt(m[1]), parseInt(m[2]) - 1, 1);
        return partitionMonth < cutoff;
      });
  }

  /**
   * @method _exportAndDropAuditPartition
   * @description Export one audit_log partition to gzipped JSONL under <rootDir>/audit,
   * verify the exported row count matches the table, then drop the partition. Rows are paged
   * out via a server-side cursor (Database#batch) rather than loading the whole partition
   * into memory at once.
   *
   * @param {Database} dbClient
   * @param {String} partition partition table name, e.g. audit_log_2026_08
   * @returns {Promise<{partition: String, rowCount: Number, archivePath: String}>}
   */
  async _exportAndDropAuditPartition(dbClient, partition) {
    const archivePath = path.join(this._auditArchiveDir(), `${partition}.jsonl.gz`);
    const tmpPath = `${archivePath}.tmp`;

    let rowCount = 0;
    const gzip = zlib.createGzip();
    const writeStream = fsSync.createWriteStream(tmpPath);
    const pipelinePromise = pipeline(gzip, writeStream);

    for await (const rows of dbClient.batch(
      `SELECT * FROM ${this.schema}.${partition} ORDER BY audit_log_id`, [], 1000
    )) {
      for( const row of rows ) {
        gzip.write(JSON.stringify(row) + '\n');
        rowCount++;
      }
    }
    gzip.end();
    await pipelinePromise;

    const countRes = await dbClient.query(`SELECT COUNT(*) AS count FROM ${this.schema}.${partition}`);
    const dbCount = parseInt(countRes.rows[0].count);

    if( rowCount !== dbCount ) {
      throw new Error(
        `Row count mismatch for ${partition}: exported ${rowCount}, table has ${dbCount}. ` +
        `Aborting rotation - archive left at ${tmpPath}, partition NOT dropped.`
      );
    }

    await fs.rename(tmpPath, archivePath);
    await dbClient.query(`DROP TABLE ${this.schema}.${partition}`);

    return { partition, rowCount, archivePath };
  }

  /**
   * @method rotateAuditLog
   * @description Export audit_log partitions older than the configured hot window
   * (config.audit.hotWindowMonths) to gzipped JSONL under <rootDir>/audit, then drop them
   * from Postgres. Also ensures the current and next month's partitions exist ahead of time.
   * Global admin only. Intended to run on a schedule (cron / k8s CronJob) rather than ad-hoc.
   *
   * @param {Object|CaskFSContext} context
   * @param {Boolean} [context.dryRun] if true, report what would be rotated without touching anything
   * @returns {Promise<Object>} { dryRun, partitions } when dryRun or nothing to rotate;
   *   { dryRun: false, rotated: [{partition, rowCount, archivePath}] } otherwise
   */
  async rotateAuditLog(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    const dbClient = context.data.dbClient || this.dbClient;
    const dryRun = !!context.data.dryRun;

    const now = new Date();
    await dbClient.query(`SELECT ${this.schema}.ensure_audit_partition($1::date)`, [now]);
    await dbClient.query(
      `SELECT ${this.schema}.ensure_audit_partition($1::date)`,
      [new Date(now.getFullYear(), now.getMonth() + 1, 1)]
    );

    const cutoff = new Date(now.getFullYear(), now.getMonth() - config.audit.hotWindowMonths, 1);
    const partitions = await this._findRotatableAuditPartitions(dbClient, cutoff);

    if( dryRun || partitions.length === 0 ) {
      return { dryRun, partitions };
    }

    await fs.mkdir(this._auditArchiveDir(), { recursive: true });

    const rotated = [];
    for( const partition of partitions ) {
      rotated.push(await this._exportAndDropAuditPartition(dbClient, partition));
    }

    await this.logAudit(context, {
      operation: 'audit.rotate',
      resourceType: 'audit_archive',
      details: { rotated: rotated.map(r => r.partition) }
    });

    return { dryRun: false, rotated };
  }

  /**
   * @method listAuditArchives
   * @description List rotated audit_log archive files under <rootDir>/audit. Global admin only.
   *
   * @param {Object|CaskFSContext} context
   * @returns {Promise<Array<{name: String, size: Number, modified: Date}>>}
   */
  async listAuditArchives(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    const dir = this._auditArchiveDir();
    let entries;
    try {
      entries = await fs.readdir(dir);
    } catch(e) {
      if( e.code === 'ENOENT' ) return [];
      throw e;
    }

    const archives = [];
    for( const name of entries ) {
      if( !AUDIT_ARCHIVE_NAME_RE.test(name) ) continue;
      const stat = await fs.stat(path.join(dir, name));
      archives.push({ name, size: stat.size, modified: stat.mtime });
    }

    return archives.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * @method getAuditArchive
   * @description Open a rotated audit_log archive file for reading. Returns the raw gzipped
   * bytes as a stream - callers that want parsed rows gunzip/parse it themselves (see
   * docs/audit-log.md for a jq/duckdb-based workflow). Global admin only.
   *
   * @param {Object|CaskFSContext} context
   * @param {String} context.name archive filename, e.g. audit_log_2026_07.jsonl.gz
   * @returns {Promise<{name: String, size: Number, stream: ReadableStream}>}
   */
  async getAuditArchive(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    const name = context.data.name;
    if( !AUDIT_ARCHIVE_NAME_RE.test(name || '') ) {
      throw new Error(`Invalid audit archive filename: ${name}`);
    }

    const filePath = path.join(this._auditArchiveDir(), name);
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch(e) {
      if( e.code === 'ENOENT' ) throw new MissingResourceError('AuditArchive', name);
      throw e;
    }

    return { name, size: stat.size, stream: fsSync.createReadStream(filePath) };
  }

  /**
   * @method deleteAuditArchive
   * @description Permanently delete a rotated audit_log archive file from disk. Global admin
   * only. This action is itself recorded to the audit log (operation 'audit.delete_archive').
   *
   * @param {Object|CaskFSContext} context
   * @param {String} context.name archive filename, e.g. audit_log_2026_07.jsonl.gz
   * @returns {Promise<{name: String, deleted: Boolean}>}
   */
  async deleteAuditArchive(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    const name = context.data.name;
    if( !AUDIT_ARCHIVE_NAME_RE.test(name || '') ) {
      throw new Error(`Invalid audit archive filename: ${name}`);
    }

    const filePath = path.join(this._auditArchiveDir(), name);
    try {
      await fs.unlink(filePath);
    } catch(e) {
      if( e.code === 'ENOENT' ) throw new MissingResourceError('AuditArchive', name);
      throw e;
    }

    await this.logAudit(context, {
      operation: 'audit.delete_archive',
      resourceType: 'audit_archive',
      resourcePath: name
    });

    return { name, deleted: true };
  }

  /**
   * @method _auditArchiveDir
   * @description Absolute path to the on-disk directory where rotated audit_log partitions
   * are archived - <rootDir>/audit, mirroring the CAS layer's <rootDir>/cas convention
   * (see Cas#rootSubPath in src/lib/cas.js).
   * @returns {String}
   */
  _auditArchiveDir() {
    return path.join(config.rootDir, 'audit');
  }

  /**
   * @method _findRotatableAuditPartitions
   * @description List audit_log partition table names entirely older than cutoff.
   * @param {Database} dbClient
   * @param {Date} cutoff - a partition covering a month strictly before this is rotatable
   * @returns {Promise<Array<String>>} partition table names, oldest first
   */
  async _findRotatableAuditPartitions(dbClient, cutoff) {
    const res = await dbClient.query(`
      SELECT c.relname
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_class p ON p.oid = i.inhparent
      JOIN pg_namespace n ON n.oid = p.relnamespace
      WHERE n.nspname = $1 AND p.relname = 'audit_log'
      ORDER BY c.relname
    `, [this.schema]);

    return res.rows
      .map(r => r.relname)
      .filter(name => {
        const m = name.match(/^audit_log_(\d{4})_(\d{2})$/);
        if( !m ) return false;
        const partitionMonth = new Date(parseInt(m[1]), parseInt(m[2]) - 1, 1);
        return partitionMonth < cutoff;
      });
  }

  /**
   * @method _exportAndDropAuditPartition
   * @description Export one audit_log partition to gzipped JSONL under <rootDir>/audit,
   * verify the exported row count matches the table, then drop the partition. Rows are paged
   * out via a server-side cursor (Database#batch) rather than loading the whole partition
   * into memory at once.
   *
   * @param {Database} dbClient
   * @param {String} partition partition table name, e.g. audit_log_2026_08
   * @returns {Promise<{partition: String, rowCount: Number, archivePath: String}>}
   */
  async _exportAndDropAuditPartition(dbClient, partition) {
    const archivePath = path.join(this._auditArchiveDir(), `${partition}.jsonl.gz`);
    const tmpPath = `${archivePath}.tmp`;

    let rowCount = 0;
    const gzip = zlib.createGzip();
    const writeStream = fsSync.createWriteStream(tmpPath);
    const pipelinePromise = pipeline(gzip, writeStream);

    for await (const rows of dbClient.batch(
      `SELECT * FROM ${this.schema}.${partition} ORDER BY audit_log_id`, [], 1000
    )) {
      for( const row of rows ) {
        gzip.write(JSON.stringify(row) + '\n');
        rowCount++;
      }
    }
    gzip.end();
    await pipelinePromise;

    const countRes = await dbClient.query(`SELECT COUNT(*) AS count FROM ${this.schema}.${partition}`);
    const dbCount = parseInt(countRes.rows[0].count);

    if( rowCount !== dbCount ) {
      throw new Error(
        `Row count mismatch for ${partition}: exported ${rowCount}, table has ${dbCount}. ` +
        `Aborting rotation - archive left at ${tmpPath}, partition NOT dropped.`
      );
    }

    await fs.rename(tmpPath, archivePath);
    await dbClient.query(`DROP TABLE ${this.schema}.${partition}`);

    return { partition, rowCount, archivePath };
  }

  /**
   * @method rotateAuditLog
   * @description Export audit_log partitions older than the configured hot window
   * (config.audit.hotWindowMonths) to gzipped JSONL under <rootDir>/audit, then drop them
   * from Postgres. Also ensures the current and next month's partitions exist ahead of time.
   * Global admin only. Intended to run on a schedule (cron / k8s CronJob) rather than ad-hoc.
   *
   * @param {Object|CaskFSContext} context
   * @param {Boolean} [context.dryRun] if true, report what would be rotated without touching anything
   * @returns {Promise<Object>} { dryRun, partitions } when dryRun or nothing to rotate;
   *   { dryRun: false, rotated: [{partition, rowCount, archivePath}] } otherwise
   */
  async rotateAuditLog(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    const dbClient = context.data.dbClient || this.dbClient;
    const dryRun = !!context.data.dryRun;

    const now = new Date();
    await dbClient.query(`SELECT ${this.schema}.ensure_audit_partition($1::date)`, [now]);
    await dbClient.query(
      `SELECT ${this.schema}.ensure_audit_partition($1::date)`,
      [new Date(now.getFullYear(), now.getMonth() + 1, 1)]
    );

    const cutoff = new Date(now.getFullYear(), now.getMonth() - config.audit.hotWindowMonths, 1);
    const partitions = await this._findRotatableAuditPartitions(dbClient, cutoff);

    if( dryRun || partitions.length === 0 ) {
      return { dryRun, partitions };
    }

    await fs.mkdir(this._auditArchiveDir(), { recursive: true });

    const rotated = [];
    for( const partition of partitions ) {
      rotated.push(await this._exportAndDropAuditPartition(dbClient, partition));
    }

    await this.logAudit(context, {
      operation: 'audit.rotate',
      resourceType: 'audit_archive',
      details: { rotated: rotated.map(r => r.partition) }
    });

    return { dryRun: false, rotated };
  }

  /**
   * @method listAuditArchives
   * @description List rotated audit_log archive files under <rootDir>/audit. Global admin only.
   *
   * @param {Object|CaskFSContext} context
   * @returns {Promise<Array<{name: String, size: Number, modified: Date}>>}
   */
  async listAuditArchives(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    const dir = this._auditArchiveDir();
    let entries;
    try {
      entries = await fs.readdir(dir);
    } catch(e) {
      if( e.code === 'ENOENT' ) return [];
      throw e;
    }

    const archives = [];
    for( const name of entries ) {
      if( !AUDIT_ARCHIVE_NAME_RE.test(name) ) continue;
      const stat = await fs.stat(path.join(dir, name));
      archives.push({ name, size: stat.size, modified: stat.mtime });
    }

    return archives.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * @method getAuditArchive
   * @description Open a rotated audit_log archive file for reading. Returns the raw gzipped
   * bytes as a stream - callers that want parsed rows gunzip/parse it themselves (see
   * docs/audit-log.md for a jq/duckdb-based workflow). Global admin only.
   *
   * @param {Object|CaskFSContext} context
   * @param {String} context.name archive filename, e.g. audit_log_2026_07.jsonl.gz
   * @returns {Promise<{name: String, size: Number, stream: ReadableStream}>}
   */
  async getAuditArchive(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    const name = context.data.name;
    if( !AUDIT_ARCHIVE_NAME_RE.test(name || '') ) {
      throw new Error(`Invalid audit archive filename: ${name}`);
    }

    const filePath = path.join(this._auditArchiveDir(), name);
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch(e) {
      if( e.code === 'ENOENT' ) throw new MissingResourceError('AuditArchive', name);
      throw e;
    }

    return { name, size: stat.size, stream: fsSync.createReadStream(filePath) };
  }

  /**
   * @method deleteAuditArchive
   * @description Permanently delete a rotated audit_log archive file from disk. Global admin
   * only. This action is itself recorded to the audit log (operation 'audit.delete_archive').
   *
   * @param {Object|CaskFSContext} context
   * @param {String} context.name archive filename, e.g. audit_log_2026_07.jsonl.gz
   * @returns {Promise<{name: String, deleted: Boolean}>}
   */
  async deleteAuditArchive(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    const name = context.data.name;
    if( !AUDIT_ARCHIVE_NAME_RE.test(name || '') ) {
      throw new Error(`Invalid audit archive filename: ${name}`);
    }

    const filePath = path.join(this._auditArchiveDir(), name);
    try {
      await fs.unlink(filePath);
    } catch(e) {
      if( e.code === 'ENOENT' ) throw new MissingResourceError('AuditArchive', name);
      throw e;
    }

    await this.logAudit(context, {
      operation: 'audit.delete_archive',
      resourceType: 'audit_archive',
      resourcePath: name
    });

    return { name, deleted: true };
  }

  /**
   * @method getAuditLog
   * @description Get the full audit history for one file or directory, oldest first. Not
   * paginated - callers needing bounded result sizes should query caskfs.audit_log directly.
   * Requires write permission on the resource (not read or admin - audit details can reveal
   * sensitive operation info, so this is intentionally gated more tightly than most read paths).
   *
   * Resolves the resource's current id (file_id/directory_id) and queries by
   * (resource_type, resource_id) rather than resource_path, since resource_id is stable across
   * renames/moves while resource_path is only a point-in-time label - this is what lets a
   * resource's history survive a rename and still show up here.
   *
   * @param {Object|CaskFSContext} context
   * @param {String} context.filePath resource path to get history for (file or directory)
   * @param {Boolean} [context.isFile=false] true if filePath names a file, false for a directory
   * @param {String} [context.requestor] user name of the requestor
   * @param {DatabaseClient} [context.dbClient] optional database client to use
   * @returns {Promise<Array<Object>>} raw caskfs.audit_log rows, oldest first
   */
  async getAuditLog(context={}) {
    context = createContext(context, this.dbClient);
    const isFile = !!context.data.isFile;

    await this.checkPermissions(context, { permission: 'write', isFile });

    const dbClient = context.data.dbClient || this.dbClient;
    let resourceId;

    if( isFile ) {
      const fileParts = path.parse(context.data.filePath);
      const res = await dbClient.query(`
        SELECT file_id FROM ${this.schema}.file_view WHERE directory = $1 AND filename = $2
      `, [fileParts.dir, fileParts.base]);
      if( res.rows.length === 0 ) {
        throw new MissingResourceError('File', context.data.filePath);
      }
      resourceId = res.rows[0].file_id;
    } else {
      const res = await dbClient.query(`
        SELECT ${this.schema}.get_directory_id($1) AS directory_id
      `, [context.data.filePath]);
      if( !res.rows[0]?.directory_id ) {
        throw new MissingResourceError('Directory', context.data.filePath);
      }
      resourceId = res.rows[0].directory_id;
    }

    return dbClient.getAuditLogForResource({
      resourceType: isFile ? 'file' : 'directory',
      resourceId
    });
  }

  /**
   * @method createDirectory
   * @description Create a new empty directory, and any missing intermediate parent
   * directories, within CaskFS. Fails if a directory or file already exists at the path.
   *
   * @param {Object|CaskFSContext} context context or object with directory property
   * @param {String} context.directory Required. full path of the directory to create
   * @param {String} [context.requestor] user name of the requestor
   * @param {Boolean} [context.ignoreAcl] if true, skip ACL checks
   * @param {DatabaseClient} [context.dbClient] optional database client to use
   *
   * @returns {Promise<Object>} object with the created directory path
   */
  async createDirectory(context={}) {
    context = createContext(context, this.dbClient);

    if( !context.data.directory ) {
      throw new Error('directory is required');
    }
    if( context.data.directory !== '/' && context.data.directory.endsWith('/') ) {
      context.update({
        directory: context.data.directory.slice(0, -1)
      });
    }
    const directoryPath = context.data.directory;

    if( directoryPath === '/' ) {
      throw new Error('Cannot create the root directory');
    }

    // write permission is required on the nearest existing ancestor directory - canWriteFile
    // walks up automatically when the target itself does not exist yet, which is exactly
    // what's needed for a not-yet-created directory.
    await this.canWriteFile({
      filePath: directoryPath,
      requestor: context.data.requestor,
      ignoreAcl: context.data.ignoreAcl,
      dbClient: context.data.dbClient
    });

    if( await context.data.dbClient.pathExists(directoryPath) ) {
      throw new DuplicateFileError(directoryPath);
    }

    await this.runInTransaction(async (dbClient) => {
      const directoryId = await this.directory.mkdir(directoryPath, { dbClient });
      await this.logAudit(context, {
        operation: 'directory.create',
        resourceType: 'directory',
        resourceId: directoryId,
        resourcePath: directoryPath,
        dbClient
      });
    });

    this.logger.info(`Directory created: ${directoryPath}`, context.logSignal);

    return { directory: directoryPath };
  }

  /**
   * @method deleteDirectory
   * @description Recursively delete a directory and all its files and subdirectories.
   *
   * @param {Object|CaskFSContext} context context or options object
   * @param {String} context.directory directory path to delete
   * @param {String} [context.requestor] user name of the requestor
   * @param {Boolean} [context.softDelete] if true, skip CAS file removal
   * @param {Boolean} [context.deleteLineage] if true, also recursively delete every downstream
   *                                  lineage derivative of each file removed (see deleteFile)
   * @param {DatabaseClient} [context.dbClient] optional database client to use
   * @param {Function} [context.onDeleteFile] optional callback invoked after each file deletion; receives (filePath)
   * @param {Boolean} [context.ignoreMissing] if true, silently no-op instead of throwing MissingResourceError
   *                                  when the target directory (or, during recursion, a subdirectory or file
   *                                  reached along the way) does not exist. Default: false
   * @returns {Promise<Object>} result object: deleted (boolean) - true if the target directory existed and
   *                                  was removed, false if it was already missing and ignoreMissing caused
   *                                  a no-op
   */
  async deleteDirectory(context={}) {
    context = createContext(context);
    let dirPath = context.data.directory;

    if( !context.data.rootDir ) {
      let dbClient = new Database({
        type: context.data.dbType || config.database.client
      });

      context.update({
        rootDir: dirPath,
        dbClient
      });
    }

    if( dirPath === '/' ) {
      throw new Error('Cannot delete root directory');
    }

    // TODO: need to fix this, perhaps loop by 100s
    context.data.limit = 100000;
    let ls = await this.ls(context);
    for( let file of ls.files ) {
      let fileResult;
      try {
        fileResult = await this.deleteFile({
          filePath: file.filepath,
          requestor: context.data.requestor,
          ip: context.data.ip,
          corkTraceId: context.data.corkTraceId,
          dbClient: context.data.dbClient,
          softDelete: context.data.softDelete,
          deleteLineage: context.data.deleteLineage,
          onDeleteFile: context.data.onDeleteFile,
          ignoreMissing: context.data.ignoreMissing,
          ignoreAcl: true
        });
      } catch( err ) {
        // a lineage cascade triggered by an earlier file in this listing may have already
        // removed this file (e.g. it was a downstream derivative of that file)
        if( context.data.deleteLineage && err instanceof MissingResourceError ) {
          continue;
        }
        throw err;
      }
      // ignoreMissing may have no-op'd this file (e.g. a concurrent delete raced this listing)
      if( fileResult.deleted === false ) {
        continue;
      }
      this.logger.info(`Deleted file: ${file.filepath}`, context.logSignal);
      if( context.data.onDeleteFile ) {
        context.data.onDeleteFile(file.filepath);
      }
    }

    // remove all sub-directories recursively
    for( let dir of ls.directories ) {
      await this.deleteDirectory(
        createContext({
          directory: dir.fullname,
          requestor: context.data.requestor,
          ip: context.data.ip,
          corkTraceId: context.data.corkTraceId,
          rootDir: context.data.rootDir,
          dbClient: context.data.dbClient,
          softDelete: context.data.softDelete,
          deleteLineage: context.data.deleteLineage,
          onDeleteFile: context.data.onDeleteFile,
          ignoreMissing: context.data.ignoreMissing
        })
      );
    }

    // finally remove the directory itself - resolve its id before the delete, since the row
    // (and therefore its directory_id) won't exist to look up afterward
    let deletedDirectoryRow;
    try {
      deletedDirectoryRow = await context.data.dbClient.getDirectory(dirPath);
    } catch( err ) {
      if( context.data.ignoreMissing && err instanceof MissingResourceError ) {
        this.logger.info(`Skipped delete of missing directory: ${dirPath}`, context.logSignal);
        if( dirPath === context.data.rootDir ) {
          await context.data.dbClient.end();
        }
        return { deleted: false };
      }
      throw err;
    }
    await this.directory.delete({directory: dirPath, dbClient: context.data.dbClient});

    await this.logAudit(context, {
      operation: 'directory.delete',
      resourceType: 'directory',
      resourceId: deletedDirectoryRow.directory_id,
      resourcePath: dirPath
    });

    this.logger.info(`Directory deleted: ${dirPath}`, context.logSignal);

    if( dirPath === context.data.rootDir ) {
      await context.data.dbClient.end();
      this.logger.info(`Completed delete of root directory: ${dirPath}`);
    }

    return { deleted: true };
  }

  /**
   * @method _deleteFileRecord
   * @description Internal helper: delete a single file's RDF triples, file row, and CAS entry
   * within the caller's already-open transaction. Assumes an advisory lock has already been
   * acquired for the file's path.
   *
   * @param {Object} metadata metadata for the file being deleted (from this.metadata())
   * @param {CaskFSContext} context active context; context.data.dbClient must be an open transaction
   * @returns {Promise<Object>} cas.delete() response ({fileDeleted, referencesRemaining})
   */
  async _deleteFileRecord(metadata, context) {
    // remove RDF triples first
    await this.rdf.delete(metadata, {dbClient: context.data.dbClient});

    // remove the file record
    await context.data.dbClient.query(`
      DELETE FROM ${this.schema}.file WHERE file_id = $1
    `, [metadata.file_id]);

    return this.cas.delete(metadata.hash_value, {
      softDelete: context.data.softDelete || false,
      dbClient: context.data.dbClient
    });
  }

  /**
   * @method _deleteLineageDerivatives
   * @description Internal helper: recursively delete every downstream lineage derivative of the
   * given file (files derived FROM it, and files derived from those, transitively), depth-first
   * so the deepest derivatives are removed before their parents. Runs inside the caller's open
   * transaction. A visited set guards against revisiting a file already processed.
   *
   * @param {String} fileId file_id whose derivatives should be deleted
   * @param {CaskFSContext} context active context; context.data.dbClient must be an open transaction
   * @param {Set<String>} visited file_ids already processed; mutated in place
   * @returns {Promise<Array<String>>} filepaths of the derivative files that were deleted
   */
  async _deleteLineageDerivatives(fileId, context, visited) {
    let deletedPaths = [];

    let derivatives = await lineage.getDerivatives({fileId, dbClient: context.data.dbClient});
    for( let derivative of derivatives ) {
      if( visited.has(derivative.from_file_id) ) continue;
      visited.add(derivative.from_file_id);

      let derivativeContext = createContext({
        filePath: derivative.from_filepath,
        requestor: context.data.requestor,
        ip: context.data.ip,
        corkTraceId: context.data.corkTraceId,
        dbClient: context.data.dbClient,
        softDelete: context.data.softDelete,
        ignoreAcl: context.data.ignoreAcl
      });
      await this.canWriteFile(derivativeContext);
      let derivativeMetadata = await this.metadata(derivativeContext);

      // recurse first so the deepest derivatives are deleted before their immediate parent
      let nested = await this._deleteLineageDerivatives(derivative.from_file_id, context, visited);
      deletedPaths.push(...nested);

      let lockKey = this._lockKeyFromString(derivative.from_filepath);
      await context.data.dbClient.query(`SELECT pg_advisory_xact_lock($1)`, [lockKey]);
      let derivativeCasResp = await this._deleteFileRecord(derivativeMetadata, derivativeContext);

      await this.logAudit(derivativeContext, {
        operation: 'file.delete',
        resourceType: 'file',
        resourceId: derivativeMetadata.file_id,
        resourcePath: derivative.from_filepath,
        details: {
          fileDeleted: derivativeCasResp.fileDeleted,
          referencesRemaining: derivativeCasResp.referencesRemaining,
          cascadedFrom: 'lineage'
        }
      });

      deletedPaths.push(derivative.from_filepath);
      if( context.data.onDeleteFile ) {
        context.data.onDeleteFile(derivative.from_filepath);
      }
    }

    return deletedPaths;
  }

  /**
   * @method deleteFile
   * @description Delete a file from the CASKFS. Removes the file record, partition keys, RDF triples, and
   * then calls the CAS delete method to remove the file from storage if no other references exist.
   *
   * @param {Object|CaskFSContext} context context or object with filePath property
   * @param {String} context.filePath file path to delete
   * @param {DatabaseClient} context.dbClient optional database client to use
   * @param {Boolean} context.softDelete if true, perform a soft delete removing the file from db but leaving hash
   *                                  file on disk even if no other references exist. Default: false
   * @param {Boolean} context.deleteLineage if true, also recursively delete every downstream lineage
   *                                  derivative of this file (files derived from it, and files derived from
   *                                  those, transitively). Lineage references (derivative_link rows) for any
   *                                  deleted file are removed automatically via ON DELETE CASCADE. Default: false
   * @param {Function} [context.onDeleteFile] optional callback invoked after each lineage-cascaded derivative
   *                                  file deletion; receives (filePath). Not invoked for the primary file.
   * @param {Boolean} [context.ignoreMissing] if true, silently no-op instead of throwing MissingResourceError
   *                                  when the target file does not exist. Default: false
   * @returns {Promise<Object>} result object: metadata (null if no-op), fileDeleted (boolean, false if no-op),
   *                                  referencesRemaining (int, null if no-op), deletedLineageFiles (array,
   *                                  empty if no-op), deleted (boolean) - true if a delete was actually performed,
   *                                  false if it no-op'd because the file was already missing (ignoreMissing only)
   */
  async deleteFile(context={}) {
    context = createContext(context, this.dbClient);

    await this.canWriteFile(context);

    let casResp, metadata, deletedLineageFiles = [];

    try {
      await context.data.dbClient.query('BEGIN');

      try {
        metadata = await this.metadata(context);
      } catch (err) {
        if( context.data.ignoreMissing && err instanceof MissingResourceError ) {
          await context.data.dbClient.query('ROLLBACK');
          this.logger.info(`Skipped delete of missing file: ${context.data.filePath}`, context.logSignal);
          return {
            metadata: null,
            fileDeleted: false,
            referencesRemaining: null,
            deletedLineageFiles: [],
            deleted: false
          };
        }
        throw err;
      }

      // wait to acquire an advisory lock for the file path to prevent multiple concurrent writes/delete to the same file path.
      // this will automatically release when the transaction is committed or rolled back, so we don't have to worry about manually releasing it.
      let lockKey = this._lockKeyFromString(context.data.filePath);
      await context.data.dbClient.query(`SELECT pg_advisory_xact_lock($1)`, [lockKey]);

      if( context.data.deleteLineage ) {
        deletedLineageFiles = await this._deleteLineageDerivatives(
          metadata.file_id, context, new Set([metadata.file_id])
        );
      }

      casResp = await this._deleteFileRecord(metadata, context);

      await this.logAudit(context, {
        operation: 'file.delete',
        resourceType: 'file',
        resourceId: metadata.file_id,
        resourcePath: context.data.filePath,
        details: {
          fileDeleted: casResp.fileDeleted,
          referencesRemaining: casResp.referencesRemaining,
          deletedLineageFiles
        }
      });

      await context.data.dbClient.query('COMMIT');

    } catch (err) {
      await context.data.dbClient.query('ROLLBACK');
      this.logger.error('Error deleting file', {error: err.message, stack: err.stack, ...context.logSignal});
      throw err;
    }

    return {
      metadata,
      fileDeleted : casResp.fileDeleted,
      referencesRemaining: casResp.referencesRemaining,
      deletedLineageFiles,
      deleted: true
    };
  }

  /**
   * @method copyFile
   * @description Copy a file within CaskFS to a new path by referencing the same hash value.
   * The CAS layer is not touched — this is a fast, metadata-only operation. The mimeType is
   * always copied from the source. Metadata and partition keys are only copied when their
   * respective flags are set.
   *
   * @param {Object|CaskFSContext} context context or object with filePath property (source path)
   * @param {String} context.filePath source file path to copy from
   * @param {String} context.requestor user name of the requestor
   * @param {Object} opts options object
   * @param {String} opts.destPath Required. destination file path
   * @param {Boolean} [opts.copyMetadata=false] if true, copy metadata from source to destination
   * @param {Boolean} [opts.copyPartitions=false] if true, copy partition keys from source to destination
   * @param {Object} [opts.metadata] metadata to apply to destination; merged over source metadata when copyMetadata is true
   * @param {Array} [opts.partitionKeys] partition keys for destination; overrides source keys when copyPartitions is true
   * @param {Boolean} [opts.replace=false] if true, replace an existing file at destPath
   *
   * @returns {Promise<CaskFSContext>} result context from the write call
   */
  async copyFile(context, opts={}) {
    context = createContext(context, this.dbClient);
    await this.canReadFile(context);

    const srcPath = context.data.filePath;
    const destPath = opts.destPath;
    if (!destPath) throw new Error('opts.destPath is required for copy');

    const srcMeta = await this.metadata(context);

    // build metadata for destination — always carry mimeType from source
    let destMetadata = opts.copyMetadata ? { ...srcMeta.metadata } : {};
    if (opts.metadata) {
      destMetadata = { ...destMetadata, ...opts.metadata };
    }
    destMetadata.mimeType = destMetadata.mimeType || srcMeta.metadata?.mimeType;

    // build partition keys for destination
    let destPartitionKeys;
    if (opts.copyPartitions) {
      destPartitionKeys = [...(srcMeta.partition_keys || [])];
    }
    if (opts.partitionKeys) {
      destPartitionKeys = opts.partitionKeys;
    }

    let writeResult;
    await this.runInTransaction(async (dbClient) => {
      writeResult = await this.write({
        filePath: destPath,
        hash: srcMeta.hash_value,
        metadata: destMetadata,
        partitionKeys: destPartitionKeys,
        replace: opts.replace || false,
        requestor: context.data.requestor,
        ip: context.data.ip,
        corkTraceId: context.data.corkTraceId
      });

      if (writeResult.hasError()) throw writeResult.getError();

      if (writeResult.data.actions.fileInsert || writeResult.data.actions.hashUpdated) {
        await this.logAudit(context, {
          operation: 'file.copy',
          resourceType: 'file',
          resourceId: writeResult.data.file?.file_id,
          resourcePath: destPath,
          details: { sourcePath: srcPath, sourceHash: srcMeta.hash_value }
        });
      }
    });

    return writeResult;
  }

  /**
   * @method copy
   * @description Copy a file or directory within CaskFS. Auto-detects whether the source is a
   * file or a directory. For a file, delegates to copyFile. For a directory, recursively lists
   * all files and copies each one, collecting errors per file rather than aborting on the first.
   * The CAS layer is never touched — this is a fast, metadata-only operation.
   *
   * @param {Object|CaskFSContext} context
   * @param {String} context.filePath source file or directory path
   * @param {String} context.requestor user name of the requestor
   * @param {Object} opts options object — forwarded to copyFile for each file
   * @param {String} opts.destPath Required. destination path
   * @param {Boolean} [opts.copyMetadata=false] copy metadata from source to destination
   * @param {Boolean} [opts.copyPartitions=false] copy partition keys from source to destination
   * @param {Object} [opts.metadata] metadata to apply to destination
   * @param {Array} [opts.partitionKeys] partition keys for destination
   * @param {Boolean} [opts.replace=false] replace existing files at destination
   *
   * @returns {Promise<CaskFSContext|Object>} copyFile result for a single file;
   *   { copied, errors } object for a directory
   */
  async copy(context, opts={}) {
    context = createContext(context, this.dbClient);

    const srcPath = context.data.filePath;
    const destPath = opts.destPath;
    if (!destPath) throw new Error('opts.destPath is required for copy');

    // detect whether source is a file
    let srcIsFile = false;
    try {
      await this.metadata(context);
      srcIsFile = true;
    } catch(e) {}

    if (srcIsFile) {
      return this.copyFile(context, opts);
    }

    // directory: page through ls recursively and copy each file
    const results = { copied: 0, errors: [] };

    const walk = async (dir) => {
      let offset = 0;
      const limit = 1000;
      while (true) {
        const result = await this.ls({ directory: dir, limit, offset, requestor: context.data.requestor });

        for (const file of (result.files || [])) {
          const srcFilePath = path.posix.join(file.directory, file.filename);
          const destFilePath = destPath + srcFilePath.slice(srcPath.length);
          try {
            await this.copyFile(
              { filePath: srcFilePath, requestor: context.data.requestor, ip: context.data.ip, corkTraceId: context.data.corkTraceId },
              { ...opts, destPath: destFilePath }
            );
            results.copied++;
          } catch(e) {
            results.errors.push({ srcFilePath, error: e.message });
          }
          // handle virtual dirs — a path that is both a file and a parent directory
          try { await walk(srcFilePath); } catch(e) {}
        }

        for (const subDir of (result.directories || [])) {
          await walk(subDir.fullname);
        }

        const fetched = (result.files?.length || 0) + (result.directories?.length || 0);
        if (fetched < limit) break;
        offset += limit;
      }
    };

    await walk(srcPath);
    return results;
  }

  /**
   * @method moveFile
   * @description Rename or move a single file within CaskFS in place. The file_id and CAS hash
   * are unchanged — only the directory_id/name pointing at them are updated, so any structural
   * metadata keyed by file_id (partition keys, derivative links) is unaffected. Destination
   * parent directories are created automatically if they do not exist.
   *
   * @param {Object|CaskFSContext} context context or object with filePath property (source path)
   * @param {String} context.filePath source file path to move from
   * @param {String} context.requestor user name of the requestor
   * @param {Object} opts options object
   * @param {String} opts.destPath Required. destination file path
   * @param {Boolean} [opts.recheckMimeType=false] if the rename changes the file extension,
   *   re-detect mimeType from the new extension instead of leaving it as-is. Off by default
   *   since mimeType may have been set manually and a rename doesn't change file bytes.
   *   resourceType is always re-derived from the (possibly-updated) mimeType and new extension
   *   when the extension changes, regardless of this flag — that half of the check is purely
   *   path-derived and safe to re-run unconditionally.
   *
   * @returns {Promise<Object>} metadata for the file at its new path, with a `reharvest`
   *   property describing the automatic post-move reharvest result
   */
  async moveFile(context, opts={}) {
    context = createContext(context, this.dbClient);

    const srcPath = context.data.filePath;
    const destPath = opts.destPath;
    if (!destPath) throw new Error('opts.destPath is required for move');
    if (destPath === srcPath) throw new Error('destPath is the same as the source path');

    // write permission is required on both the file being moved and the destination.
    // canWriteFile walks up to the nearest existing ancestor directory when the target
    // itself does not exist yet, which is exactly what we need for a not-yet-created
    // destination directory.
    await this.canWriteFile(context);
    await this.canWriteFile({ filePath: destPath, requestor: context.data.requestor, ignoreAcl: context.data.ignoreAcl, dbClient: context.data.dbClient });

    const srcMeta = await this.metadata(context);

    if (await context.data.dbClient.pathExists(destPath)) {
      throw new DuplicateFileError(destPath);
    }

    const destParts = path.parse(destPath);

    // if the rename changes the extension, resourceType (and, opt-in, mimeType) may be stale
    let metadataPatch = null;
    if (destParts.ext !== path.parse(srcPath).ext) {
      let newMimeType = srcMeta.metadata.mimeType;
      if (opts.recheckMimeType) {
        newMimeType = this.rdf.detectMimeType(destPath);
      }
      let newResourceType = this.rdf.detectResourceType(newMimeType, destPath);

      if (newMimeType !== srcMeta.metadata.mimeType || newResourceType !== srcMeta.metadata.resourceType) {
        metadataPatch = { ...srcMeta.metadata, mimeType: newMimeType, resourceType: newResourceType };
      }
    }

    await this.runInTransaction(async (dbClient) => {
      let lockKey = this._lockKeyFromString(srcPath);
      await dbClient.query(`SELECT pg_advisory_xact_lock($1)`, [lockKey]);

      const directoryId = await this.directory.mkdir(destParts.dir, { dbClient });

      await dbClient.renameFile({
        fileId: srcMeta.file_id,
        directoryId,
        name: destParts.base,
        user: context.data.requestor
      });

      if (metadataPatch) {
        await dbClient.updateFileMetadata(destPath, { metadata: metadataPatch });
      }

      await this.logAudit(context, {
        operation: 'file.move',
        resourceType: 'file',
        resourceId: srcMeta.file_id,
        resourcePath: destPath,
        details: { fromPath: srcPath, toPath: destPath },
        dbClient
      });
    });

    // resourceType flipped away from rdf: reharvest() only skips non-rdf files, it doesn't
    // clean up ones that just flipped, so purge the now-stale content triples explicitly
    if (metadataPatch && srcMeta.metadata.resourceType === 'rdf' && metadataPatch.resourceType !== 'rdf') {
      await this.rdf.delete(srcMeta, { dbClient: context.data.dbClient, ignoreAcl: true });
    }

    const reharvestResult = await this.reharvest({
      filePath: destPath,
      requestor: context.data.requestor,
      ip: context.data.ip,
      corkTraceId: context.data.corkTraceId,
      dbClient: context.data.dbClient,
      ignoreAcl: true
    });

    const result = await this.metadata({ filePath: destPath, requestor: context.data.requestor, ignoreAcl: context.data.ignoreAcl, dbClient: context.data.dbClient });
    result.reharvest = reharvestResult;
    return result;
  }

  /**
   * @method moveDirectory
   * @description Rename or move a directory, and everything under it, within CaskFS in place.
   * Every directory_id and file_id in the subtree is preserved — only paths are rewritten.
   * Destination parent directories are created automatically if they do not exist. The
   * destination path itself must not already exist; moving into an existing directory
   * (nesting, unix-mv style) is not supported — destPath becomes the new full path.
   *
   * @param {Object|CaskFSContext} context context or object with directory property (source path)
   * @param {String} context.directory source directory path to move from
   * @param {String} context.requestor user name of the requestor
   * @param {Object} opts options object
   * @param {String} opts.destPath Required. destination directory path
   *
   * @returns {Promise<Object>} object with the new directory path and a `reharvest` property
   *   describing the automatic post-move reharvest result across the moved subtree
   */
  async moveDirectory(context, opts={}) {
    context = createContext(context, this.dbClient);

    const srcDir = context.data.directory;
    const destPath = opts.destPath;
    if (!destPath) throw new Error('opts.destPath is required for move');
    if (srcDir === '/') throw new Error('Cannot move the root directory');
    if (destPath === srcDir || destPath.startsWith(srcDir + '/')) {
      throw new Error('Cannot move a directory into itself or one of its own descendants');
    }

    // confirms the source directory exists; also gives us its directory_id, which move()
    // preserves and is otherwise unrecoverable at the source path once the move completes
    const srcDirRow = await this.directory.get(context);

    await this.checkPermissions(context, { permission: 'write' });
    await this.canWriteFile({ filePath: destPath, requestor: context.data.requestor, ignoreAcl: context.data.ignoreAcl, dbClient: context.data.dbClient });

    if (await context.data.dbClient.pathExists(destPath)) {
      throw new Error(`Destination already exists: ${destPath}`);
    }

    const destParts = path.parse(destPath);

    await this.runInTransaction(async (dbClient) => {
      const parentId = await this.directory.mkdir(destParts.dir, { dbClient });
      await this.directory.move({ directory: srcDir, destPath, parentId, dbClient });

      await this.logAudit(context, {
        operation: 'directory.move',
        resourceType: 'directory',
        resourceId: srcDirRow.directory_id,
        resourcePath: destPath,
        details: { fromPath: srcDir, toPath: destPath },
        dbClient
      });
    });

    // every descendant's logical path shifted with the directory, so any rdf-resourceType
    // file anywhere in the subtree may have stale relative cask:/ references
    const reharvestResult = await this.reharvest({
      filePath: destPath,
      requestor: context.data.requestor,
      ip: context.data.ip,
      corkTraceId: context.data.corkTraceId,
      dbClient: context.data.dbClient,
      ignoreAcl: true
    });

    return { directory: destPath, reharvest: reharvestResult };
  }

  /**
   * @method move
   * @description Rename or move a file or directory within CaskFS. Auto-detects whether the
   * source is a file or a directory and delegates to moveFile or moveDirectory.
   *
   * @param {Object|CaskFSContext} context context or object with filePath property (source path,
   *   file or directory)
   * @param {String} context.filePath source path
   * @param {String} context.requestor user name of the requestor
   * @param {Object} opts options object
   * @param {String} opts.destPath Required. destination path
   *
   * @returns {Promise<Object>} moveFile result for a file; { directory } for a directory
   */
  async move(context, opts={}) {
    context = createContext(context, this.dbClient);

    const srcPath = context.data.filePath;
    if (!srcPath) throw new Error('filePath is required for move');
    if (!opts.destPath) throw new Error('opts.destPath is required for move');

    let srcIsFile = false;
    try {
      await this.metadata(context);
      srcIsFile = true;
    } catch(e) {
      if (e instanceof AclAccessError) throw e;
    }

    if (srcIsFile) {
      return this.moveFile(context, opts);
    }

    return this.moveDirectory(
      { directory: srcPath, requestor: context.data.requestor, ip: context.data.ip, corkTraceId: context.data.corkTraceId, dbClient: context.data.dbClient },
      opts
    );
  }

  /**
   * @method reharvest
   * @description Re-parse and re-store RDF triples for a file, or for every RDF-resourceType
   * file under a directory (recursively). Files whose resourceType is not 'rdf' are skipped,
   * not treated as errors. Relative `cask:/` references in a file's JSON-LD content are only
   * resolved against the file's current path at insert time, so reharvesting is what keeps
   * them correct after the file (or something it points at) has moved — see
   * docs/structural-metadata.md#a-known-boundary.
   *
   * @param {Object|CaskFSContext} context context or object with filePath property (file or directory)
   * @param {String} context.filePath path to reharvest, file or directory
   * @param {String} context.requestor user name of the requestor
   * @param {Object} [opts] options object
   * @param {DatabaseClient} [opts.dbClient] database client to use, defaults to the instance's client
   * @param {Function} [opts.onProgress] optional callback invoked on directory-enter and after each
   *                                  file attempt; receives ({type: 'directory', path}) or
   *                                  ({type: 'file', path, status: 'reharvested'|'skipped'|'error', counts})
   *
   * @returns {Promise<Object>} { reharvested: [filePath...], skipped: [filePath...], errors: [{filePath, error}] }
   */
  async reharvest(context, opts={}) {
    context = createContext(context, this.dbClient);
    const dbClient = opts.dbClient || context.data.dbClient;
    const requestor = context.data.requestor;
    const ignoreAcl = context.data.ignoreAcl;
    const onProgress = opts.onProgress;

    const srcPath = context.data.filePath;
    const results = { reharvested: [], skipped: [], errors: [] };
    const counts = () => ({
      reharvested: results.reharvested.length,
      skipped: results.skipped.length,
      errors: results.errors.length
    });

    const reharvestOne = async (filePath) => {
      let status;
      try {
        await this.canWriteFile({ filePath, requestor, ignoreAcl, dbClient });
        const meta = await this.metadata({ filePath, requestor, ignoreAcl, dbClient });

        if( meta.metadata?.resourceType !== 'rdf' ) {
          results.skipped.push(filePath);
          status = 'skipped';
          return;
        }

        await this.rdf.reharvestFile(meta.file_id, { dbClient, filepath: meta.fullPath });
        await this.logAudit(context, {
          operation: 'file.reharvest',
          resourceType: 'file',
          resourceId: meta.file_id,
          resourcePath: filePath,
          dbClient
        });
        results.reharvested.push(filePath);
        status = 'reharvested';
      } catch(e) {
        results.errors.push({ filePath, error: e.message });
        status = 'error';
      } finally {
        onProgress?.({ type: 'file', path: filePath, status, counts: counts() });
      }
    };

    // detect whether source is a file
    let srcIsFile = false;
    try {
      await this.metadata(context);
      srcIsFile = true;
    } catch(e) {}

    if( srcIsFile ) {
      await reharvestOne(srcPath);
      return results;
    }

    // directory: page through ls recursively and reharvest each rdf file
    const walk = async (dir) => {
      onProgress?.({ type: 'directory', path: dir });
      let offset = 0;
      const limit = 1000;
      while (true) {
        const result = await this.ls({ directory: dir, limit, offset, requestor });

        for (const file of (result.files || [])) {
          const filePath = path.posix.join(file.directory, file.filename);
          await reharvestOne(filePath);
          // handle virtual dirs — a path that is both a file and a parent directory
          try { await walk(filePath); } catch(e) {}
        }

        for (const subDir of (result.directories || [])) {
          await walk(subDir.fullname);
        }

        const fetched = (result.files?.length || 0) + (result.directories?.length || 0);
        if (fetched < limit) break;
        offset += limit;
      }
    };

    await walk(srcPath);
    return results;
  }

  /**
   * @method addDerivativeLink
   * @description Record that one file was derived from another (e.g. a silver file produced
   * from a bronze file). Structural metadata, kept separate from the Layer 3 RDF graph — see
   * docs/structural-metadata.md. Upserts on repeat calls for the same (from, to, relation)
   * triple, replacing metadata. Requires write access to the derivative file and read access
   * to the source file.
   *
   * @param {Object|CaskFSContext} context context or object with filePath property (the
   *   derivative file, e.g. the silver file)
   * @param {String} context.filePath path of the derivative file
   * @param {String} context.requestor user name of the requestor
   * @param {Object} opts options object
   * @param {String} opts.sourcePath Required. path of the source file (e.g. the bronze file)
   * @param {String} [opts.relation] relation URI. Default: http://schema.org/source
   * @param {String} [opts.metadata] free-form text carried alongside the link
   *
   * @returns {Promise<Object>} the created/updated derivative_link row
   */
  async addDerivativeLink(context, opts={}) {
    context = createContext(context, this.dbClient);
    await this.canWriteFile(context);

    const sourcePath = opts.sourcePath;
    if (!sourcePath) throw new Error('opts.sourcePath is required');

    const sourceContext = createContext(
      { filePath: sourcePath, requestor: context.data.requestor, dbClient: context.data.dbClient },
      this.dbClient
    );
    await this.canReadFile(sourceContext);

    const fromMeta = await this.metadata(context);
    const toMeta = await this.metadata(sourceContext);

    const link = await lineage.addLink({
      fromFileId: fromMeta.file_id,
      toFileId: toMeta.file_id,
      relation: opts.relation,
      metadata: opts.metadata,
      dbClient: context.data.dbClient
    });

    await this.logAudit(context, {
      operation: 'lineage.add_derivative_link',
      resourceType: 'derivative_link',
      resourceId: link?.derivative_link_id,
      resourcePath: context.data.filePath,
      details: { sourcePath, relation: opts.relation }
    });

    return link;
  }

  /**
   * @method removeDerivativeLink
   * @description Remove a derivative link between two files. Requires write access to the
   * derivative file.
   *
   * @param {Object|CaskFSContext} context context or object with filePath property (the
   *   derivative file)
   * @param {String} context.filePath path of the derivative file
   * @param {String} context.requestor user name of the requestor
   * @param {Object} opts options object
   * @param {String} opts.sourcePath Required. path of the source file
   * @param {String} [opts.relation] relation URI. Default: http://schema.org/source
   *
   * @returns {Promise<Object>} result of the delete query
   */
  async removeDerivativeLink(context, opts={}) {
    context = createContext(context, this.dbClient);
    await this.canWriteFile(context);

    const sourcePath = opts.sourcePath;
    if (!sourcePath) throw new Error('opts.sourcePath is required');

    const fromMeta = await this.metadata(context);
    const toMeta = await this.metadata({
      filePath: sourcePath,
      requestor: context.data.requestor,
      dbClient: context.data.dbClient
    });

    const result = await lineage.removeLink({
      fromFileId: fromMeta.file_id,
      toFileId: toMeta.file_id,
      relation: opts.relation,
      dbClient: context.data.dbClient
    });

    if( result.rows.length > 0 ) {
      await this.logAudit(context, {
        operation: 'lineage.remove_derivative_link',
        resourceType: 'derivative_link',
        resourceId: result.rows[0].derivative_link_id,
        resourcePath: context.data.filePath,
        details: { sourcePath, relation: opts.relation }
      });
    }

    return result;
  }

  /**
   * @method getDerivatives
   * @description Get files that were derived from this file (this file is the source).
   *
   * @param {Object|CaskFSContext} context context or object with filePath property
   * @param {String} context.filePath file path to look up
   * @param {String} context.requestor user name of the requestor
   * @param {Object} opts options object
   * @param {String} [opts.relation] filter by relation URI
   *
   * @returns {Promise<Array>} array of derivative_link_view rows
   */
  async getDerivatives(context, opts={}) {
    context = createContext(context, this.dbClient);
    await this.canReadFile(context);

    const meta = await this.metadata(context);
    return lineage.getDerivatives({
      fileId: meta.file_id,
      relation: opts.relation,
      dbClient: context.data.dbClient
    });
  }

  /**
   * @method getSources
   * @description Get the files this file was derived from (its lineage ancestors, one hop).
   *
   * @param {Object|CaskFSContext} context context or object with filePath property
   * @param {String} context.filePath file path to look up
   * @param {String} context.requestor user name of the requestor
   * @param {Object} opts options object
   * @param {String} [opts.relation] filter by relation URI
   *
   * @returns {Promise<Array>} array of derivative_link_view rows
   */
  async getSources(context, opts={}) {
    context = createContext(context, this.dbClient);
    await this.canReadFile(context);

    const meta = await this.metadata(context);
    return lineage.getSources({
      fileId: meta.file_id,
      relation: opts.relation,
      dbClient: context.data.dbClient
    });
  }

  /**
   * @method ensureRole
   * @description Ensure that a role exists, creating it if it does not.
   *
   * @param {Object|CaskFSContext} context
   * @param {String} context.role Required. role name
   * @param {Object} context.dbClient Optional. database client instance, defaults to instance dbClient
   * @returns {Promise<Object>} result of the insert query
   */
  async ensureRole(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    let roleId = await acl.ensureRole({
      role: context.data.role,
      dbClient: context.data.dbClient || this.dbClient
    });

    await this.logAudit(context, {
      operation: 'acl.ensure_role',
      resourceType: 'acl_role',
      resourceId: roleId,
      details: { role: context.data.role }
    });
  }

  /**
   * @method removeRole
   * @description Remove a role.  Will remove all associated permissions and user associations.
   *
   * @param {Object} context
   * @param {String} context.role Required. role name
   * @param {Object} context.dbClient Optional. database client instance, defaults to instance dbClient
   * @returns {Promise<Object>} result of the delete query
   */
  async removeRole(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    return this.runInTransaction(async (dbClient) => {
      let res = await acl.removeRole({
        role: context.data.role,
        dbClient
      });

      if( res.rows.length > 0 ) {
        await this.logAudit(context, {
          operation: 'acl.remove_role',
          resourceType: 'acl_role',
          resourceId: res.rows[0].role_id,
          details: { role: context.data.role },
          dbClient
        });
      }
    });
  }

  /**
   * @method ensureUser
   * @description Ensure that a user exists, creating it if it does not.
   *
   * @param {Object} context
   * @param {String} context.user Required. user name
   * @param {Object} context.dbClient Optional. database client instance, defaults to instance dbClient
   * @returns {Promise<Object>} result of the insert query
   */
  async ensureUser(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    let userId = await acl.ensureUser({
      user: context.data.user,
      dbClient: context.data.dbClient || this.dbClient
    });

    await this.logAudit(context, {
      operation: 'acl.ensure_user',
      resourceType: 'acl_user',
      resourceId: userId,
      details: { user: context.data.user }
    });

    return userId;
  }

  /**
   * @method removeUser
   * @description Remove a user. Also removes all of that user's role associations
   * (via foreign key cascade).
   *
   * @param {Object|CaskFSContext} context context or object with user property
   * @param {String} context.user Required. user name
   * @param {Object} context.dbClient Optional. database client instance, defaults to instance dbClient
   * @returns {Promise<Object>} result of the delete query
   */
  async removeUser(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    let res = await acl.removeUser({
      user: context.data.user,
      dbClient: context.data.dbClient || this.dbClient
    });

    if( res.rows.length > 0 ) {
      await this.logAudit(context, {
        operation: 'acl.remove_user',
        resourceType: 'acl_user',
        resourceId: res.rows[0].user_id,
        details: { user: context.data.user }
      });
    }

    return res;
  }

  /**
   * @method ensureUserRoles
   * @description Ensure that a set of user/role associations exist, 
   * creating users and roles as needed. userRoles should have the format:
   * {
   *  "user1": ["role1", "role2"],
   *  "user2": ["role2"]
   * }
   *
   * @param {Object|CaskFSContext} context
   * @param {Object} context.dbClient Optional. database client instance, defaults to instance dbClient
   * @param {String} config.requestor user name of the requestor
   * @param {Object} userRoles
   * 
   * @returns {Promise<void>}
   */
  async ensureUserRoles(context={}, userRoles={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    for (const user in userRoles) {
      for (const role of userRoles[user]) {
        await acl.ensureUserRole({
          user,
          role,
          dbClient: context.data.dbClient || this.dbClient
        });

        await this.logAudit(context, {
          operation: 'acl.ensure_user_role',
          resourceType: 'acl_role_user',
          details: { user, role }
        });
      }
    }
  }

  /**
   * @method setUserRole
   * @description Assign a role to a user.
   *
   * @param {Object|CaskFSContext} context context or object with user and role properties
   * @param {String} context.user Required. user name
   * @param {String} context.role Required. role name
   * @param {Object} context.dbClient Optional. database client instance, defaults to instance dbClient
   * @returns {Promise<Object>} result of the insert query
   */
  async setUserRole(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    return this.runInTransaction(async (dbClient) => {
      let opts = {
        user: context.data.user,
        role: context.data.role,
        dbClient
      }

      await acl.ensureUser(opts);
      await acl.ensureRole(opts);
      await acl.ensureUserRole(opts);

      await this.logAudit(context, {
        operation: 'acl.set_user_role',
        resourceType: 'acl_role_user',
        details: { user: context.data.user, role: context.data.role },
        dbClient
      });

      return acl.getRole(opts);
    });
  }

  /**
   * @method removeUserRole
   * @description Remove a role from a user.
   *
   * @param {Object|CaskFSContext} context context or object with user and role properties
   * @param {String} context.user Required. user name
   * @param {String} context.role Required. role name
   * @param {Object} context.dbClient Optional. database client instance, defaults to instance dbClient
   * @returns {Promise<Object>} result of the delete query
   */
  async removeUserRole(context={}) {
    context = createContext(context, this.dbClient);

    await this.allowAdminAction(context);

    return this.runInTransaction(async (dbClient) => {
      let res = await acl.removeUserRole({
        user: context.data.user,
        role: context.data.role,
        dbClient
      });

      if( res.rows.length > 0 ) {
        await this.logAudit(context, {
          operation: 'acl.remove_user_role',
          resourceType: 'acl_role_user',
          resourceId: res.rows[0].acl_role_user_id,
          details: { user: context.data.user, role: context.data.role },
          dbClient
        });
      }

      return res;
    });
  }

  /**
   * @method getUserRoles
   * @description Get all roles assigned to a user. A requestor may always look up their own
   * roles (e.g. for a "whoami"/"my permissions" feature); looking up another user's roles
   * requires the global admin role.
   *
   * @param {Object|CaskFSContext} context context or object with user property
   * @param {String} context.user Required. user name
   * @param {String} context.requestor user name of the requestor
   * @param {String} [context.search] optional case-insensitive substring filter on role name
   * @param {Number} [context.limit=25] max rows to return
   * @param {Number} [context.offset=0] rows to skip
   * @param {Object} context.dbClient Optional. database client instance, defaults to instance dbClient
   * @returns {Promise<Object>} {total, roles: [roleName]}
   */
  async getUserRoles(context={}) {
    context = createContext(context, this.dbClient);
    if( context.data.user !== context.data.requestor ) {
      await this.allowAdminAction(context);
    }

    return acl.getUserRoles({
      user: context.data.user,
      search: context.data.search,
      limit: context.data.limit,
      offset: context.data.offset,
      dbClient: context.data.dbClient || this.dbClient
    });
  }

  /**
   * @method getRole
   * @description Get the users assigned to a role.
   *
   * @param {Object|CaskFSContext} context context or object with role property
   * @param {String} context.role Required. role name
   * @param {String} [context.search] optional case-insensitive substring filter on username
   * @param {Number} [context.limit=25] max rows to return
   * @param {Number} [context.offset=0] rows to skip
   * @param {Object} context.dbClient Optional. database client instance, defaults to instance dbClient
   * @returns {Promise<Object>} {total, users: [{userId, user}]}
   */
  async getRole(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    return acl.getRole({
      role: context.data.role,
      search: context.data.search,
      limit: context.data.limit,
      offset: context.data.offset,
      dbClient: context.data.dbClient || this.dbClient
    });
  }

  /**
   * @method getRoles
   * @description Get defined roles.
   *
   * @param {Object|CaskFSContext} context
   * @param {String} [context.search] optional case-insensitive substring filter on role name
   * @param {Number} [context.limit=25] max rows to return
   * @param {Number} [context.offset=0] rows to skip
   * @param {Object} context.dbClient Optional. database client instance, defaults to instance dbClient
   * @returns {Promise<Object>} {total, roles: [{roleId, role, created}]}
   */
  async getRoles(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    return acl.getRoles({
      search: context.data.search,
      limit: context.data.limit,
      offset: context.data.offset,
      dbClient: context.data.dbClient || this.dbClient
    });
  }

  /**
   * @method getDirectoryAcls
   * @description List directories that own an ACL, sorted by path ascending, optionally
   * filtered by a case-insensitive regex on the directory path. Global admin only.
   *
   * @param {Object|CaskFSContext} context
   * @param {String} [context.regex] optional case-insensitive regex filter on directory path
   * @param {Boolean} [context.publicOnly=false] only include directories whose ACL is public
   * @param {Number} [context.limit=25] max rows to return
   * @param {Number} [context.offset=0] rows to skip
   * @param {Boolean} [context.includePermissions=false] include each directory's permissions
   * @param {Object} context.dbClient Optional. database client instance, defaults to instance dbClient
   * @returns {Promise<Object>} {total, directories: [{directory, directoryId, public, modified, permissions?}]}
   */
  async getDirectoryAcls(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    return acl.getRootDirectoryAcls({
      regex: context.data.regex,
      publicOnly: !!context.data.publicOnly,
      limit: context.data.limit,
      offset: context.data.offset,
      includePermissions: !!context.data.includePermissions,
      dbClient: context.data.dbClient || this.dbClient
    });
  }

  /**
   * @method getUsers
   * @description Get defined users.
   *
   * @param {Object|CaskFSContext} context
   * @param {String} [context.search] optional case-insensitive substring filter on username
   * @param {Number} [context.limit=25] max rows to return
   * @param {Number} [context.offset=0] rows to skip
   * @param {Object} context.dbClient Optional. database client instance, defaults to instance dbClient
   * @returns {Promise<Object>} {total, users: [{userId, user, created}]}
   */
  async getUsers(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    return acl.getUsers({
      search: context.data.search,
      limit: context.data.limit,
      offset: context.data.offset,
      dbClient: context.data.dbClient || this.dbClient
    });
  }

  /**
   * @method setDirectoryPublic
   * @description Set a directory as public or private.  Will create the root directory ACL if needed.
   * 
   * 
   * @param {Object|CaskFSContext} context context or object with directory property
   * @param {String} context.directory Required. directory path
   * @param {Boolean|String} context.permission Required. true/false or 'true'/'false' to set public/private
   * @param {String} context.requestor user name of the requestor 
   */
  async setDirectoryPublic(context={}) {

    context = createContext(context, this.dbClient);
    await this.canUpdateDirAcl(context);

    await this.runInTransaction(async (dbClient) => {
      let {rootDirectoryAclId, directoryId} = await acl.ensureRootDirectoryAcl({
        dbClient : dbClient,
        directory : context.data.directory,
        isPublic : (context.data.permission === 'true') || context.data.permission === true
      });

      await acl.setDirectoryAcl({
        dbClient : dbClient,
        rootDirectoryAclId,
        directoryId
      });

      await this.logAudit(context, {
        operation: 'directory.set_public',
        resourceType: 'directory',
        resourceId: directoryId,
        resourcePath: context.data.directory,
        details: { public: (context.data.permission === 'true') || context.data.permission === true },
        dbClient
      });

    });
  }

  /**
   * @method setDirectoryPermission
   * @description Grant a permission to a principal (a role or a user) on a directory. Will
   * create the root directory ACL if needed. Note, all child directories will inherit the
   * permission unless explicitly overridden.
   *
   * @param {Object|CaskFSContext} context
   * @param {String} context.principal Required. role name or username, per context.principalType
   * @param {String} [context.principalType='role'] 'role' or 'user'
   * @param {String} context.directory Required. directory path
   * @param {String} context.permission Required. permission to set, one of 'read', 'write', 'admin'
   * @param {String} context.requestor user name of the requestor
   */
  async setDirectoryPermission(context={}) {
    context = createContext(context, this.dbClient);

    context.update({filePath: context.data.directory});
    await this.canUpdateDirAcl(context);

    await this.runInTransaction(async (dbClient) => {
      let {aclPermissionId, rootDirectoryAclId, directoryId} = await acl.setDirectoryPermission({
        dbClient,
        principal: context.data.principal,
        principalType: context.data.principalType,
        directory: context.data.directory,
        permission: context.data.permission
      });

      await acl.setDirectoryAcl({
        dbClient,
        rootDirectoryAclId,
        directoryId
      });

      await this.logAudit(context, {
        operation: 'directory.grant_permission',
        resourceType: 'acl_permission',
        resourceId: aclPermissionId,
        resourcePath: context.data.directory,
        details: {
          principal: context.data.principal,
          principalType: context.data.principalType || 'role',
          permission: context.data.permission
        },
        dbClient
      });

    });
  }

  /**
   * @method removeDirectoryPermission
   * @description Remove a permission for a principal (a role or a user) on a directory.
   *
   * @param {Object|CaskFSContext} context context or object with directory property
   * @param {String} context.principal Required. role name or username, per context.principalType
   * @param {String} [context.principalType='role'] 'role' or 'user'
   * @param {String} context.directory Required. directory path
   * @param {Object} context.dbClient Optional. database client instance, defaults to instance dbClient
   */
  async removeDirectoryPermission(context={}) {
    context = createContext(context, this.dbClient);

    await this.canUpdateDirAcl(context);

    await this.runInTransaction(async (dbClient) => {
      let res = await acl.removeDirectoryPermission({
        dbClient,
        principal: context.data.principal,
        principalType: context.data.principalType,
        directory: context.data.directory,
        permission: context.data.permission
      });

      if( res.rows.length > 0 ) {
        await this.logAudit(context, {
          operation: 'directory.revoke_permission',
          resourceType: 'acl_permission',
          resourceId: res.rows[0].acl_permission_id,
          resourcePath: context.data.directory,
          details: {
            principal: context.data.principal,
            principalType: context.data.principalType || 'role',
            permission: context.data.permission
          },
          dbClient
        });
      }
    });
  }

  /**
   * @method removeDirectoryAcl
   * @description Remove all permissions for a directory ACL.  Child directories will inherit from the nearest
   * ancestor with a directory ACL.
   * 
   * @param {Object|CaskFSContext} context context or object with directory property
   * @param {String} context.directory Required. directory path
   * @param {Object} context.dbClient Optional. database client instance, defaults to instance dbClient
   * @returns {Promise<void>}
   */
  async removeDirectoryAcl(context={}) {
    context = createContext(context, this.dbClient);

    await this.canUpdateDirAcl(context);

    await this.runInTransaction(async (dbClient) => {
      const directoryRow = await dbClient.getDirectory(context.data.directory);

      await acl.removeRootDirectoryAcl({
        dbClient, directory: context.data.directory
      });

      await this.logAudit(context, {
        operation: 'directory.remove_acl',
        resourceType: 'directory',
        resourceId: directoryRow.directory_id,
        resourcePath: context.data.directory,
        dbClient
      });
    });
  }

  /**
   * @method getDirectoryAcl
   * @description Get the directory ACL for a given directory, including inherited permissions.
   *
   * @param {Object|CaskFSContext} context context or object with filePath property
   * @param {String} context.filePath directory path to get ACL for
   * @param {String} context.requestor user name of the requestor
   * @param {Object} context.dbClient optional database client to use
   * @returns {Promise<Object>} directory ACL object
   */
  async getDirectoryAcl(context={}) {
    context = createContext(context, this.dbClient);

    await this.canUpdateDirAcl(context);

    return acl.getDirectoryAcl({
      dbClient: context.data.dbClient || this.dbClient,
      directory: context.data.filePath
    });
  }

  /**
   * @method hasPermission
   * @description Non-throwing self-check: does context.data.requestor have a specific
   * permission on a directory (or file)? Unlike testPermission (an admin-only diagnostic for
   * evaluating an arbitrary target user), this never requires the caller to already be an
   * admin - it only ever evaluates the caller's own identity, so it's safe to expose to any
   * logged-in user. Intended for the webapp to decide whether to show write/admin-only UI
   * controls for the current user.
   *
   * @param {Object|CaskFSContext} context
   * @param {String} context.directory or context.filePath - path to check
   * @param {String} context.requestor - user name to check (the caller's own identity)
   * @param {Object} opts
   * @param {String} opts.permission Required. one of 'read', 'write', 'admin'
   * @param {Boolean} [opts.isFile=false] whether the path is a file (vs. a directory)
   * @returns {Promise<Boolean>} true if the requestor has the permission
   */
  async hasPermission(context={}, opts={}) {
    context = createContext(context, this.dbClient);
    try {
      await this.checkPermissions(context, { permission: opts.permission, isFile: opts.isFile, noContextUpdate: true });
      return true;
    } catch(e) {
      if( e instanceof AclAccessError ) return false;
      throw e;
    }
  }

  /**
   * @method getPermissions
   * @description Non-throwing bulk self-check: what permissions (read/write/admin) does
   * context.data.requestor have on a directory? Like hasPermission, but returns all three
   * booleans from one query instead of checking one permission at a time. Directory-only (no
   * isFile support), since the webapp only ever needs this for directory-scoped UI controls.
   * Same ACL-disabled/global-admin shortcut as checkPermissions - only ever evaluates the
   * caller's own identity.
   *
   * @param {Object|CaskFSContext} context
   * @param {String} context.directory - directory path to check
   * @param {String} context.requestor - user name to check (the caller's own identity)
   * @returns {Promise<Object>} {read, write, admin} booleans
   */
  async getPermissions(context={}) {
    context = createContext(context, this.dbClient);
    const dbClient = context.data.dbClient || this.dbClient;

    const lookupRequired = await acl.aclLookupRequired({
      requestor: context.data.requestor,
      dbClient,
      ignoreAcl: context.data.ignoreAcl || false
    });
    if( !lookupRequired ) {
      return { read: true, write: true, admin: true };
    }

    return acl.getPermissions({
      dbClient,
      requestor: context.data.requestor,
      filePath: context.data.directory
    });
  }

  /**
   * @method testPermission
   * @description Test whether a given user would have a specific permission on a file or
   * directory. A global admin-only diagnostic: context.requestor is the caller performing the
   * test (must be an admin), and context.user is the (distinct) target being evaluated -
   * null/undefined evaluates public access.
   *
   * @param {Object|CaskFSContext} context
   * @param {String} context.requestor Required. user name of the caller performing the test (must be an admin)
   * @param {String} [context.user] target user name to evaluate; omit to test public access
   * @param {String} context.filePath Required. file or directory path to test
   * @param {String} context.permission Required. one of 'read', 'write', 'admin'
   * @param {Boolean} [context.isFile=false] whether filePath is a file (vs. a directory)
   * @param {Object} context.dbClient Optional. database client instance, defaults to instance dbClient
   * @returns {Promise<Boolean>} true if the target user would have the permission
   */
  async testPermission(context={}) {
    context = createContext(context, this.dbClient);
    await this.allowAdminAction(context);

    return acl.hasPermission({
      dbClient: context.data.dbClient || this.dbClient,
      requestor: context.data.user || null,
      filePath: context.data.filePath,
      permission: context.data.permission,
      isFile: context.data.isFile || false
    });
  }

  /**
   * @method getCasLocation
   * @description Get the CAS storage location for a given file path.  This will determine the 
   * hash based filepath as well as the bucket if using cloud storage.
   *
   * @param {CaskFSContext} context
   * @param {String} context.data.filePath file path to evaluate
   * @param {String} context.data.bucket optional bucket to override auto-path bucket
   * @param {String} context.data.partitionKeys optional partition key or array of partition keys to add
   * @returns {Promise<Object>} object with bucket and path
   */
  async getCasLocation(context={}) {
    let values = await this.getAutoPathValues(context);
    return await this.cas.getLocation(values.bucket);
  }


  /**
   * @method loadAutoPathRulesFromFile
   * @description Load auto-path rules from a JSON file and apply them. See {@link
   * CaskFs#loadAutoPathRules} for the shape of the file and what gets applied.
   *
   * @param {String} filePath path to JSON file with auto-path rules
   * @returns {Promise<Array<Object>>} see {@link CaskFs#loadAutoPathRules}
   */
  async loadAutoPathRulesFromFile(filePath) {
    if( path.isAbsolute(filePath) === false ) {
      filePath = path.resolve(process.cwd(), filePath);
    }
    if( !(await fs.stat(filePath)).isFile() ) {
      throw new Error(`File not found: ${filePath}`);
    }

    let data = JSON.parse(await fs.readFile(filePath, 'utf-8'));
    return this.loadAutoPathRules(data);
  }

  /**
   * @method loadAutoPathRules
   * @description Apply a batch of auto-path rules. Rules that are new or have actually changed
   * are written and (for `partition` rules) trigger a retroactive rescan of existing files;
   * rules that are byte-for-byte identical to what's already stored are skipped entirely — this
   * matters because a full rescan over every file is expensive, so re-running the same rule set
   * repeatedly should be cheap once nothing has changed.
   *
   * @param {Object} data object with optional `bucket`/`partition` keys, each an array of rule
   *                       objects (see {@link AutoPath#set} for the rule shape)
   * @returns {Promise<Array<{name: String, type: String, updated: Boolean}>>} one entry per rule
   *          processed; `updated` is false when the rule was unchanged and therefore skipped
   */
  async loadAutoPathRules(data={}) {
    let results = [];

    for( let type in this.autoPath ) {
      if( !data[type] ) continue;
      for( let rule of data[type] ) {
        let updated = await this.autoPath[type].set(rule);
        this.logger.info(`Auto-path rule '${rule.name}' (${type}) ${updated ? 'applied' : 'unchanged, skipped'}`);
        results.push({name: rule.name, type, updated: !!updated});
      }
    }

    return results;
  }


  /**
   * @method getAutoPathValues
   * @description Get the auto-path values (eg bucket and partition keys) for a given file path.  
   * This will return the bucket and partition keys based on the configured auto-path rules.
   *
   * @param {Object|CaskFSContext} context context or object with filePath property
   * @param {String} context.filePath file path to evaluate
   * @param {String} context.bucket optional bucket to override auto-path bucket
   * @param {String|Array} context.partitionKeys optional partition key or array of partition keys to add
   *
   * @returns {Promise<Object>} object with bucket and partitionKeys array
   */
  async getAutoPathValues(context={}) {
    context = createContext(context, this.dbClient);

    let results = {};
    for( let type in this.autoPath ) { 
      results[type] = await this.autoPath[type].getFromPath(context.data.filePath);
    }

    // override bucket if passed in context
    if( context.data.bucket ) {
      results.bucket = context.data.bucket;
    } else if( results.bucket.length > 0 ) {
      results.bucket = results.bucket[0]; // take the first bucket if multiple matched
    } else {
      results.bucket = null;
    }

    return results;
  }

  /**
   * @method runInTransaction
   * @description Open a new database client connection, start a transaction, run the provided function,
   * commit the transaction and close the connection. If any error occurs, rollback the transaction.
   * Function is passed the dbClient as the first argument.  Function can be async.
   * 
   * @param {Function} fn function to run in the transaction, passed the dbClient as the first argument
   * @returns {any} result of the function
   */
  async runInTransaction(fn) {
    let dbClient = await this.openTransaction();
    let result;
    try {
      result = await fn(dbClient);
    } catch(err) {
      await dbClient.query('ROLLBACK');
      throw err;  
    }
    await dbClient.query('COMMIT');
    await dbClient.end();
    return result;
  }

  /**
   * @method openTransaction
   * @description Open a new database client connect, open transaction and return the db client.
   * 
   * @returns {DatabaseClient} database client with open transaction
   */
  async openTransaction() {
    let dbClient = new Database({type: this.opts.dbType || config.database.client});
    await dbClient.connect();
    await dbClient.query('BEGIN');
    return dbClient;
  }

  /**
   * @method logAudit
   * @description Record a mutating operation to the audit trail (see config.audit). No-op
   * unless config.audit.enabled is true, so callers never need their own flag check. Uses
   * whatever dbClient is already open on the context, if any, so the audit row commits
   * atomically with the operation it describes - if that transaction rolls back, no audit
   * row exists either. Callers should only call this after confirming a real state change
   * occurred (e.g. skip on a dedup'd no-op write) so re-running an idempotent operation
   * doesn't inflate the audit log with rows that don't represent anything happening.
   *
   * @param {CaskFSContext} context active context; requestor/ip/corkTraceId/dbClient are read from it
   * @param {Object} opts
   * @param {String} opts.operation dotted operation name, e.g. 'file.write'
   * @param {String} opts.resourceType resource type, e.g. 'file', 'directory', 'acl_role'
   * @param {String} [opts.resourceId] UUID of the affected resource
   * @param {String} [opts.resourcePath] point-in-time path label for the resource
   * @param {Object} [opts.details] operation-specific payload
   * @param {DatabaseClient} [opts.dbClient] explicit dbClient to use instead of the one on
   *   context - needed inside a runInTransaction() callback, where the transactional client
   *   is only available as that callback's argument, not yet reflected on context
   * @returns {Promise<void>}
   */
  async logAudit(context, opts={}) {
    if( !config.audit.enabled ) return;

    let dbClient = opts.dbClient || context.data.dbClient || this.dbClient;
    await dbClient.insertAuditLog({
      requestor: context.data.requestor,
      ip: context.data.ip,
      corkTraceId: context.data.corkTraceId,
      operation: opts.operation,
      resourceType: opts.resourceType,
      resourceId: opts.resourceId,
      resourcePath: opts.resourcePath,
      details: opts.details
    });
  }

  /**
   * @method allowAdminAction
   * @description Assert that the requestor has global admin permissions. Returns true if ACLs are
   * disabled, the ignoreAcl flag is set, or the user has an admin role. Otherwise throws
   * AclAccessError. Used to gate system-wide user/role management (not scoped to any directory).
   *
   * @param {Object|CaskFSContext} context
   * @param {String} context.requestor requestor user name
   * @param {Boolean} context.ignoreAcl if true, skip ACL checks and always return true
   * @param {DatabaseClient} context.dbClient optional database client to use
   * @throws {AclAccessError} if the requestor is not an admin and ACL enforcement is active
   * @returns {Promise<Boolean>} true if the action is allowed
   */
  async allowAdminAction(context) {
    context.setDbClientIfNotSet(this.dbClient);

    // this function runs proper checks to see if:
    // 1. ACLs are enabled
    // 2. if the ignoreAcl flag is set
    // 3. if the user has an admin role
    const lookupRequired = await acl.aclLookupRequired({
      requestor: context.data.requestor,
      dbClient: context.data.dbClient,
      ignoreAcl: context.data.ignoreAcl || false
    });
    if( lookupRequired ) {
      throw new AclAccessError('Admin access required', context.data.requestor, null, 'admin');
    }
    return true;
  }

  /**
   * @method canReadFile
   * @description Check if a user has read access to a file.  Returns true or throws an error if not.
   * 
   * @param {Object} context
   * @param {String} context.data.requestor requestor user name
   * @param {String} context.data.filePath file path to check
   * @param {Boolean} context.data.ignoreAcl if true, skip ACL checks and always return true
   * @param {DatabaseClient} context.data.dbClient optional database client to use
   * @returns 
   */
  async canReadFile(context={}) {
    context = createContext(context, this.dbClient);
    return this.checkPermissions(
      context,
      {
        permission: 'read',
        isFile: true
      }
    );
  }

  /**
   * @method canWriteFile
   * @description Check if a user has write access to a file.  Returns true or throws an error if not.
   * 
   * @param {Object} context
   * @param {String} context.data.requestor requestor user name
   * @param {String} context.data.filePath file path to check
   * @param {Boolean} context.data.ignoreAcl if true, skip ACL checks and always return true
   * @param {DatabaseClient} context.data.dbClient optional database client to use
   * @returns
   */
  async canWriteFile(context={}) {
    context = createContext(context, this.dbClient);
    return this.checkPermissions(
      context,
      {
        permission: 'write',
        isFile: true
      }
    );
  }

  /**
   * @method canUpdateDirAcl
   * @description Check if a user has admin access to update directory ACLs.  Returns true or throws an error if not.
   * 
   * @param {CaskFsContext} context
   * @param {String} context.data.requestor requestor user name
   * @param {Boolean} context.data.ignoreAcl if true, skip ACL checks and always return true
   * @param {DatabaseClient} context.data.dbClient optional database client to use
   * 
   * @returns 
   */
  async canUpdateDirAcl(context={}) {
    context = createContext(context, this.dbClient);
    return this.checkPermissions(
      context, {permission: 'admin'}
    );
  }

  /**
   * @method checkPermissions
   * @description Check if a user has a specific permission on a file or directory.  
   * Returns true or throws an error if not.  Will skip checks and return true if ACLs are disabled
   * 
   * @param {CaskFSContext} context
   * @param {String} context.data context object with properties
   * @param {String} context.data.requestor requestor user name
   * @param {String} context.data.filePath file path to check
   * @param {String} context.data.permission permission to check (read, write, admin)
   * @param {Boolean} context.data.ignoreAcl if true, skip ACL checks and always return true
   * @param {DatabaseClient} context.data.dbClient optional database client to use
   * @param {Object} opts 
   * @param {String} opts.permission permission to check (read, write, admin)
   * @param {Boolean} opts.isFile if true, check permissions for a file, otherwise for a directory
   * @param {Boolean} opts.noContextUpdate if true, do not update the context ignoreAcl property
   * @returns 
   */
  async checkPermissions(context, opts={}) {
    let dbClient = opts.dbClient || this.dbClient;

    let aclCheckOpts = {
      ignoreAcl: context.data.ignoreAcl || false,
      requestor: context.data.requestor,
      filePath: context.data.directory || context.data.filePath,
      permission: opts.permission || context.data.permission,
      isFile: context.data.directory ? false : (opts.isFile || false),
      dbClient: dbClient
    };

    if( !(await acl.aclLookupRequired(aclCheckOpts)) ) {
      if( opts.noContextUpdate !== true ) {
        context.update({ignoreAcl: true});
      }
      return true;
    }

    let hasAccess = await acl.hasPermission(aclCheckOpts);
    if( !hasAccess ) {
      throw new AclAccessError('Access denied', aclCheckOpts.requestor, aclCheckOpts.filePath, aclCheckOpts.permission);
    }

    if( opts.noContextUpdate !== true ) {
      context.update({ignoreAcl: true});
    }
    return true;
  }

  async powerWash() {
    if( !config.powerwashEnabled ) {
      throw new Error('Powerwash is not enabled in the configuration');
    }
    await this.cas.powerWash();
    await this.dbClient.powerWash();
    await this.dbClient.init();
  }

  _arrayEquals(arr1, arr2) {
    if( arr1.length !== arr2.length ) return false;
    for( let val of arr1 ) {
      if( !arr2.includes(val) ) return false;
    }
    return true;
  }

  /**
   * @method _applyGitPatch
   * @description Apply git metadata patch to existing metadata object.  Removes any existing git- properties
   * before applying the patch.  Only git values in 'patch' object that are defined and non-null will be applied.
   * 
   * @param {Object} patch key/value pairs to patch for allowed git metadata properties 
   * @param {Object} metadata main metadata object to apply the patch to
   * 
   * @returns {Object} updated metadata object
   */
  _applyGitPatch(patch={}, metadata={}) {
    if( !patch ) patch = {};
    if( !metadata ) metadata = {};

    // always remove all git- properties first
    for( let key in metadata ) {
      if( key.startsWith('git-') ) {
        delete metadata[key];
      }
    }

    // apply the patch
    for( let key of config.git.metadataProperties ) {
      if( patch[key] === undefined || patch[key] === null ) continue;
      metadata[`git-${key}`] = patch[key];
    }

    return metadata;
  }


  /**
   * @method export
   * @description Export all CAS content and optionally ACL / auto-partition data to a
   * streaming .tar.gz archive.  Each unique hash is written exactly once.
   *
   * @param {String} destPath - absolute path to write the .tar.gz archive to
   * @param {Object} opts
   * @param {String} opts.rootDir - required. only export files under this CaskFS path
   * @param {Boolean} [opts.includeAcl=false] - include ACL data (roles, users, permissions)
   * @param {Boolean} [opts.includeAutoPartition=false] - include auto-partition rules
   * @param {Function} [opts.cb] - progress callback `({type, current, total, hash}) => {}`
   *
   * @returns {Promise<{hashCount: number, fileCount: number}>} export summary
   */
  /**
   * @method exportPreflight
   * @description Return hash and file counts for a prospective export without streaming data.
   * @param {Object} opts
   * @param {String} opts.rootDir - Only count files under this CaskFS path
   * @returns {Promise<{hashCount: number, fileCount: number}>}
   */
  exportPreflight(opts={}) {
    return this.transfer.exportPreflight(opts);
  }

  export(destPath, opts={}) {
    return this.transfer.export(destPath, opts);
  }

  /**
   * @method close
   * @description Close the database client connection.
   *
   * @returns
   */
  close() {
    return this.dbClient.end();
  }
}

export default CaskFs;
