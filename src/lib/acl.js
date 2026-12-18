import { getLogger } from './logger.js';
import { AclAccessError, InvalidRegexError } from './errors.js';
import config from './config.js';
import path from 'path';

class AclCache {

  constructor() {
    this.userRoleCache = new Map();
    this.dirPermissionsCache = new Map();
    this.dirAllPermissionsCache = new Map();
  }

  setUserRole(user, role, value) {
    if( config.acl.enabledCache !== true ) {
      return null;
    }
    let key = user+'-'+role;

    if( this.userRoleCache.has(key) ) {
      return null;
    }

    this.userRoleCache.set(key, value);
    setTimeout(() => {
      this.userRoleCache.delete(key);
    }, config.acl.cacheTTL);
  }

  getUserRole(user, role) {
    if( config.acl.enabledCache !== true ) {
      return null;
    }
    return this.userRoleCache.get(user+'-'+role);
  }

  setDirPermissions(user, filePath, permission, value) {
    if( config.acl.enabledCache !== true ) {
      return null;
    }
    let key = user+'-'+filePath+'-'+permission;
    if( this.dirPermissionsCache.has(key) ) {
      return null;
    }

    this.dirPermissionsCache.set(key, value);
    setTimeout(() => {
      this.dirPermissionsCache.delete(key);
    }, config.acl.cacheTTL);
  }

  getDirPermissions(user, filePath, permission) {
    if( config.acl.enabledCache !== true ) {
      return null;
    }
    return this.dirPermissionsCache.get(user+'-'+filePath+'-'+permission);
  }

  setAllDirPermissions(user, filePath, value) {
    if( config.acl.enabledCache !== true ) {
      return null;
    }
    let key = user+'-'+filePath;
    if( this.dirAllPermissionsCache.has(key) ) {
      return null;
    }

    this.dirAllPermissionsCache.set(key, value);
    setTimeout(() => {
      this.dirAllPermissionsCache.delete(key);
    }, config.acl.cacheTTL);
  }

  getAllDirPermissions(user, filePath) {
    if( config.acl.enabledCache !== true ) {
      return null;
    }
    return this.dirAllPermissionsCache.get(user+'-'+filePath) ?? null;
  }

}

// TODO: add caching for user roles and directory permissions

class Acl {

  constructor() {
    this.logger = getLogger('acl');
    this.cache = new AclCache();
    this.ALLOWED_PERMISSIONS = new Set(['read', 'write', 'admin']);
  }

  get enabled() {
    return config.acl.enabled !== undefined ? config.acl.enabled : false;
  }

  set enabled(value) {
    config.acl.enabled = value;
  }

  /**
   * @method aclLookupRequired
   * @description Determine if an ACL lookup is required based on the following conditions:
   * - If opts.ignoreAcl is true, no lookup is required.
   * - If ACLs are disabled in the config, no lookup is required.
   * - If the user is an admin, no lookup is required.
   * 
   * @param {Object} opts
   * @param {String} opts.requestor - The user to check.
   * @param {Object} opts.dbClient - The database client instance.
   * @param {Boolean} opts.ignoreAcl - If true, skip ACL lookup.
   *  
   * @returns {Promise<Boolean>} - True if an ACL lookup is required, false otherwise.
   */
  async aclLookupRequired(opts={}) {
    if( opts.ignoreAcl === true ) {
      return false;
    }
    if( this.enabled === false ) {
      return false;
    }
    if( await this.isAdmin(opts) ) {
      return false;
    }
    return true;
  }

  /**
   * @method isAdmin
   * @description Check if a user has the config defined admin role.
   * A wrapper around userInRole for convenience.
   * 
   * @param {Object} opts
   * @param {String} opts.requestor - The user to check.
   * @param {Object} opts.dbClient - The database client instance.
   * 
   * @returns {Promise<Boolean>} - True if the user is an admin, false otherwise.
   */
  async isAdmin(opts={}) {
    return this.userInRole({ 
      ...opts, 
      role: config.acl.adminRole
    });
  }

  /**
   * @method userInRole
   * @description Check if a user is in a specific role.
   * 
   * @param {Object} opts
   * @param {String} opts.requestor - The user to check.
   * @param {String} opts.role - The role to check.
   * @param {Object} opts.dbClient - The database client instance.
   *
   * @returns {Promise<Boolean>} - True if the user is in the role, false otherwise. 
   */
  async userInRole(opts={}) {
    let { role, dbClient } = opts;
    if( !role || !dbClient ) {
      throw new Error('User, role and dbClient are required');
    }

    if( !opts.requestor ) return false;

    if( opts.requestor === config.acl.superAdminUser ) return true;

    let cached = this.cache.getUserRole(opts.requestor, role);
    if( cached !== null ) return cached;

    let result = await dbClient.query(`
      SELECT 1 FROM ${config.database.schema}.acl_user_roles_view
      WHERE "user" = $1 AND "role" = $2
    `, [opts.requestor, role]);



    let value = result.rows.length > 0;
    this.cache.setUserRole(opts.requestor, role, value);
    return value;
  }

  /**
   * @method hasPermission
   * @description Check if a user has a specific permission on a file.
   * 
   * @param {Object} opts
   * @param {String} opts.requestor - The user to check permissions for.
   * @param {String} opts.filePath - The file or directory path to check permissions on.
   * @param {String} opts.permission - The permission to check (e.g. 'read', 'write', 'admin').
   * @param {Boolean} opts.isFile - Whether the path is a file. Default is false.
   * @param {Object} opts.dbClient - The database client instance.
   * @returns {Promise<Boolean>} - True if the user has the specified permission, false otherwise.
   */
  async hasPermission(opts={}) {
    let { filePath, permission, dbClient } = opts;

    if( !filePath || !permission || !dbClient ) {
      throw new Error('filePath, permission and dbClient are required');
    }

    if( !this.ALLOWED_PERMISSIONS.has(permission) ) {
      throw new AclAccessError('Invalid permission', opts.requestor, filePath, permission);
    }

    let cached = this.cache.getDirPermissions(opts.requestor || 'PUBLIC', filePath, permission);
    if( cached !== null ) return cached;

    if( !opts.requestor ) {
      // cheat and only allow read access for public if no user is provided
      if( permission !== 'read' ) return false;
    }
    let args = [filePath];

    // handle user being null (public access)
    let user = opts.requestor;
    let withQueries = [];
    let userSelectQuery = '';
    if( !user ) {
      user = null;
      userSelectQuery = 'user_id IS NULL';
    } else {
      withQueries.push(`acluser AS (
        SELECT user_id FROM ${config.database.schema}.acl_user WHERE name = $2
      )`);
      userSelectQuery = 'user_id = (SELECT user_id FROM acluser)';
      // userSelectQuery = '(user_id = (SELECT user_id FROM acluser) OR user_id IS NULL)';
      args.push(user);
    }

    // handle are we checking a file or directory
    let isFile = opts.isFile || false;
    if( isFile ) {
      // write permission on files could be on directories that doesn't exist yet
      // so we need to look the first parent directory that does exist
      if( permission === 'write' ) {
        // TODO: optimize this to use recursive CTE or ltree extension
        let paths = filePath.split('/').filter(p => p !== '');
        let lookupPaths = [];
        for( let i = paths.length; i > 0; i-- ) {
          lookupPaths.push('/'+paths.slice(0, i).join('/'));
        }
        lookupPaths.push('/');

        withQueries.push(`dir AS (
          SELECT directory_id FROM ${config.database.schema}.directory WHERE fullname = ANY($1)
          ORDER BY LENGTH(fullname) DESC LIMIT 1
        )`);
        args[0] = lookupPaths;

      // read or admin permission on files can just look it up directly
      } else {
        withQueries.push(`dir AS (
          SELECT directory_id FROM ${config.database.schema}.file_view WHERE filepath = $1
        )`);
      }
    // directory, just look it up directly
    } else {
      withQueries.push(`dir AS (
        SELECT directory_id FROM ${config.database.schema}.directory WHERE fullname = $1
      )`);
    }

    let resp = await dbClient.query(`
      WITH ${withQueries.join(', ')}
      SELECT * FROM ${config.database.schema}.has_permission(
        (SELECT directory_id FROM dir)::UUID,
        '${permission}',
        ${user ? `(SELECT user_id FROM acluser)::UUID` : 'NULL'}
      )
    `, args);

    let value = false;
    if( resp.rows.length > 0 ) {
      value = resp.rows[0].has_permission;
    }

    this.cache.setDirPermissions(opts.requestor || 'PUBLIC', filePath, permission, value);
    return value;
  }

  /**
   * @method getPermissions
   * @description Check all three permissions (read/write/admin) a user has on a directory in a
   * single query, using caskfs.get_permission() directly instead of has_permission()'s
   * single-permission wrapper. Directory-only (no isFile support) - built for the
   * my-permission self-check endpoint, which never checks files.
   *
   * @param {Object} opts
   * @param {String} opts.requestor - The user to check permissions for.
   * @param {String} opts.filePath - The directory path to check permissions on.
   * @param {Object} opts.dbClient - The database client instance.
   * @returns {Promise<Object>} - {read, write, admin} booleans.
   */
  async getPermissions(opts={}) {
    let { filePath, dbClient } = opts;

    if( !filePath || !dbClient ) {
      throw new Error('filePath and dbClient are required');
    }

    let cached = this.cache.getAllDirPermissions(opts.requestor || 'PUBLIC', filePath);
    if( cached !== null ) return cached;

    let user = opts.requestor || null;
    let args = [filePath];
    let withQueries = [`dir AS (
      SELECT directory_id FROM ${config.database.schema}.directory WHERE fullname = $1
    )`];
    let userSelect = 'NULL';
    if( user ) {
      withQueries.push(`acluser AS (
        SELECT user_id FROM ${config.database.schema}.acl_user WHERE name = $2
      )`);
      args.push(user);
      userSelect = '(SELECT user_id FROM acluser)::UUID';
    }

    let resp = await dbClient.query(`
      WITH ${withQueries.join(', ')}
      SELECT
        COALESCE(bool_or(can_read), FALSE) AS can_read,
        COALESCE(bool_or(can_write), FALSE) AS can_write,
        COALESCE(bool_or(is_admin), FALSE) AS is_admin
      FROM ${config.database.schema}.get_permission(
        (SELECT directory_id FROM dir)::UUID,
        ${userSelect}
      )
    `, args);

    let value = { read: false, write: false, admin: false };
    if( resp.rows.length > 0 ) {
      value = {
        read: resp.rows[0].can_read,
        write: resp.rows[0].can_write,
        admin: resp.rows[0].is_admin
      };
    }

    this.cache.setAllDirPermissions(opts.requestor || 'PUBLIC', filePath, value);
    return value;
  }

  /**
   * @method getUserRoles
   * @description Get roles for a specific user, optionally filtered by a case-insensitive
   * substring match on role name and paginated.
   *
   * @param {Object} opts
   * @param {String} opts.user Required. username
   * @param {Object} opts.dbClient Required. database client instance
   * @param {String} [opts.search] optional case-insensitive substring filter on role name
   * @param {Number} [opts.limit=25] max rows to return
   * @param {Number} [opts.offset=0] rows to skip
   *
   * @returns {Promise<Object>} {total, roles: [roleName]}
   */
  async getUserRoles(opts={}) {
    let { user, dbClient, search } = opts;
    if( !user || !dbClient ) {
      throw new Error('User and dbClient are required');
    }
    let limit = opts.limit != null ? Number(opts.limit) : 25;
    let offset = opts.offset != null ? Number(opts.offset) : 0;

    let params = [user];
    let searchClause = '';
    if( search ) {
      params.push(`%${search}%`);
      searchClause = `AND r.name ILIKE $${params.length}`;
    }
    params.push(limit);
    const limitIdx = params.length;
    params.push(offset);
    const offsetIdx = params.length;

    let res = await dbClient.query(`
      SELECT r.name AS role, COUNT(*) OVER() AS total
      FROM ${config.database.schema}.acl_role r
      JOIN ${config.database.schema}.acl_role_user ur ON r.role_id = ur.role_id
      JOIN ${config.database.schema}.acl_user u ON ur.user_id = u.user_id
      WHERE u.name = $1
      ${searchClause}
      ORDER BY r.name
      LIMIT $${limitIdx} OFFSET $${offsetIdx}`, params);

    return {
      total: res.rows[0] ? parseInt(res.rows[0].total, 10) : 0,
      roles: res.rows.map(r => r.role)
    };
  }

  /**
   * @method getRoleId
   * @description Get the role ID for a specific role name.
   *
   * @param {Object} opts
   * @param {String} opts.role Required. role name
   * @param {Object} opts.dbClient Required. database client instance
   * @returns {Promise<String>} role ID or null if it does not exist
   */
  getRoleId(opts={}) {
    let { role, dbClient } = opts;
    if( !role || !dbClient ) {
      throw new Error('Role and dbClient are required');
    }
    return dbClient.query(`SELECT role_id FROM ${config.database.schema}.acl_role WHERE name = $1`, [role]);
  }

  /**
   * @method getRole
   * @description Get the users assigned to a specific role, optionally filtered by a
   * case-insensitive substring match on username and paginated.
   *
   * @param {Object} opts
   * @param {String} opts.role Required. role name
   * @param {Object} opts.dbClient Required. database client instance
   * @param {String} [opts.search] optional case-insensitive substring filter on username
   * @param {Number} [opts.limit=25] max rows to return
   * @param {Number} [opts.offset=0] rows to skip
   * @returns {Promise<Object>} {total, users: [{userId, user}]}
   */
  async getRole(opts={}) {
    let { role, dbClient, search } = opts;
    if( !role || !dbClient ) {
      throw new Error('Role and dbClient are required');
    }
    let limit = opts.limit != null ? Number(opts.limit) : 25;
    let offset = opts.offset != null ? Number(opts.offset) : 0;

    let params = [role];
    let searchClause = '';
    if( search ) {
      params.push(`%${search}%`);
      searchClause = `AND u.name ILIKE $${params.length}`;
    }
    params.push(limit);
    const limitIdx = params.length;
    params.push(offset);
    const offsetIdx = params.length;

    let res = await dbClient.query(`
      SELECT u.user_id AS "userId", u.name AS user, COUNT(*) OVER() AS total
      FROM ${config.database.schema}.acl_user u
      JOIN ${config.database.schema}.acl_role_user ru ON u.user_id = ru.user_id
      JOIN ${config.database.schema}.acl_role r ON ru.role_id = r.role_id
      WHERE r.name = $1
      ${searchClause}
      ORDER BY u.name
      LIMIT $${limitIdx} OFFSET $${offsetIdx}`, params);

    return {
      total: res.rows[0] ? parseInt(res.rows[0].total, 10) : 0,
      users: res.rows.map(({total, ...r}) => r)
    };
  }

  /**
   * @method getRoles
   * @description Get defined roles, optionally filtered by a case-insensitive substring match
   * on role name and paginated.
   *
   * @param {Object} opts
   * @param {Object} opts.dbClient Required. database client instance
   * @param {String} [opts.search] optional case-insensitive substring filter on role name
   * @param {Number} [opts.limit=25] max rows to return
   * @param {Number} [opts.offset=0] rows to skip
   * @returns {Promise<Object>} {total, roles: [{roleId, role, created}]}, ordered by name
   */
  async getRoles(opts={}) {
    let { dbClient, search } = opts;
    if( !dbClient ) {
      throw new Error('dbClient is required');
    }
    let limit = opts.limit != null ? Number(opts.limit) : 25;
    let offset = opts.offset != null ? Number(opts.offset) : 0;

    let params = [];
    let where = '';
    if( search ) {
      params.push(`%${search}%`);
      where = `WHERE name ILIKE $${params.length}`;
    }
    params.push(limit);
    const limitIdx = params.length;
    params.push(offset);
    const offsetIdx = params.length;

    let res = await dbClient.query(`
      SELECT role_id AS "roleId", name AS role, created, COUNT(*) OVER() AS total
      FROM ${config.database.schema}.acl_role
      ${where}
      ORDER BY name
      LIMIT $${limitIdx} OFFSET $${offsetIdx}`, params);

    return {
      total: res.rows[0] ? parseInt(res.rows[0].total, 10) : 0,
      roles: res.rows.map(({total, ...r}) => r)
    };
  }

  /**
   * @method getUsers
   * @description Get defined users, optionally filtered by a case-insensitive substring match
   * on username and paginated.
   *
   * @param {Object} opts
   * @param {Object} opts.dbClient Required. database client instance
   * @param {String} [opts.search] optional case-insensitive substring filter on username
   * @param {Number} [opts.limit=25] max rows to return
   * @param {Number} [opts.offset=0] rows to skip
   * @returns {Promise<Object>} {total, users: [{userId, user, created}]}, ordered by name
   */
  async getUsers(opts={}) {
    let { dbClient, search } = opts;
    if( !dbClient ) {
      throw new Error('dbClient is required');
    }
    let limit = opts.limit != null ? Number(opts.limit) : 25;
    let offset = opts.offset != null ? Number(opts.offset) : 0;

    let params = [];
    let where = '';
    if( search ) {
      params.push(`%${search}%`);
      where = `WHERE name ILIKE $${params.length}`;
    }
    params.push(limit);
    const limitIdx = params.length;
    params.push(offset);
    const offsetIdx = params.length;

    let res = await dbClient.query(`
      SELECT user_id AS "userId", name AS user, created, COUNT(*) OVER() AS total
      FROM ${config.database.schema}.acl_user
      ${where}
      ORDER BY name
      LIMIT $${limitIdx} OFFSET $${offsetIdx}`, params);

    return {
      total: res.rows[0] ? parseInt(res.rows[0].total, 10) : 0,
      users: res.rows.map(({total, ...r}) => r)
    };
  }

  /**
   * @method ensureRole
   * @description Ensure a role exists.  If it does not exist, it will be created.
   *
   * @param {Object} opts
   * @param {String} opts.role Required. role name
   * @param {Object} opts.dbClient Required. database client instance
   * @returns {Promise<String>} role ID
   */
  async ensureRole(opts={}) {
    let { role, dbClient } = opts;
    if( !role || !dbClient ) {
      throw new Error('Role and dbClient are required');
    }
    let res = await dbClient.query(`INSERT INTO ${config.database.schema}.acl_role (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING role_id`, [role]);
    if( res.rows.length === 0 ) {
      res = await dbClient.query(`SELECT role_id FROM ${config.database.schema}.acl_role WHERE name = $1`, [role]);
    }
    return res.rows[0].role_id;
  }

  /**
   * @method removeRole
   * @description Remove a role.  This will also remove all user-role associations.
   * 
   * @param {Object} opts
   * @param {String} opts.role Required. role name
   * @param {Object} opts.dbClient Required. database client instance
   * @returns {Promise<Object>} result of the delete query
   */
  async removeRole(opts={}) {
    let { role, dbClient } = opts;
    if( !role || !dbClient ) {
      throw new Error('Role and dbClient are required');
    }
    let res = await dbClient.query(`DELETE FROM ${config.database.schema}.acl_role WHERE name = $1 RETURNING role_id`, [role]);
    return res;
  }

  /**
   * @method ensureUser
   * @description Ensure a user exists.  If it does not exist, it will be created.
   *
   * @param {Object} opts
   * @param {String} opts.user Required. user name
   * @param {Object} opts.dbClient Required. database client instance
   * @returns {Promise<String>} user ID
   */
  async ensureUser(opts={}) {
    let { user, dbClient } = opts;
    if( !user || !dbClient ) {
      throw new Error('User and dbClient are required');
    }
    let res = await dbClient.query(
      `INSERT INTO ${config.database.schema}.acl_user (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING user_id`, 
      [user]
    );
    if( res.rows.length === 0 ) {
      res = await dbClient.query(`SELECT user_id FROM ${config.database.schema}.acl_user WHERE name = $1`, [user]);
    }
    return res.rows[0].user_id;
  }

  /**
   * @method removeUser
   * @description Remove a user.  This will also remove all user-role associations
   * via foreign key constraints delete cascade.
   * 
   * @param {Object} opts
   * @param {String} opts.user Required. user name
   * @param {Object} opts.dbClient Required. database client instance
   * @returns {Promise<Object>} result of the delete query
   */
  async removeUser(opts={}) {
    let { user, dbClient } = opts;
    if( !user || !dbClient ) {
      throw new Error('User and dbClient are required');
    }
    let res = await dbClient.query(`DELETE FROM ${config.database.schema}.acl_user WHERE name = $1 RETURNING user_id`, [user]);
    return res;
  }

  /**
   * @method getUserId
   * @description Get the user ID for a specific user name. Callers use this to look up a
   * requestor for ACL/permission checks, where an unrecognized user (e.g. authenticated
   * upstream but never provisioned into CaskFS because they've never been granted a role or
   * permission) must degrade to anonymous/public-only access rather than fail the request -
   * so this returns null instead of throwing when the user does not exist.
   *
   * @param {Object} opts
   * @param {String} opts.user Required. user name
   * @param {Object} opts.dbClient Required. database client instance
   * @returns {Promise<String|null>} user ID, or null if the user does not exist
   */
  async getUserId(opts={}) {
    let { user, dbClient } = opts;
    if( !user || !dbClient ) {
      throw new Error('User and dbClient are required');
    }
    let res = await dbClient.query(`SELECT user_id FROM ${config.database.schema}.acl_user WHERE name = $1`, [user]);
    if( res.rows.length === 0 ) {
      return null;
    }
    return res.rows[0].user_id;
  }

  /**
   * @method ensureUserRole
   * @description Ensure a user-role association exists.  If either
   * the user or role do not exist, they will be created. If the association
   * does not exist, it will be created.
   *
   * @param {Object} opts
   * @param {String} opts.user Required. user name
   * @param {String} opts.role Required. role name
   * @param {Object} opts.dbClient Required. database client instance
   * @returns {Promise<void>}
   */
  async ensureUserRole(opts={}) {
    let { user, role, dbClient } = opts;
    if( !user || !role || !dbClient ) {
      throw new Error('User, role and dbClient are required');
    }
    let userId = await this.ensureUser({ user, dbClient });
    let roleId = await this.ensureRole({ role, dbClient });
    await dbClient.query(`INSERT INTO ${config.database.schema}.acl_role_user (user_id, role_id) VALUES ($1, $2) ON CONFLICT (user_id, role_id) DO NOTHING`, [userId, roleId]);    
  }

  /**
   * @method removeUserRole
   * @description Remove a user-role association.
   * 
   * @param {Object} opts
   * @param {String} opts.user Required. user name
   * @param {String} opts.role Required. role name
   * @param {Object} opts.dbClient Required. database client instance
   * @returns {Promise<Object>} result of the delete query
   */
  async removeUserRole(opts={}) {
    let { user, role, dbClient } = opts;
    if( !user || !role || !dbClient ) {
      throw new Error('User, role and dbClient are required');
    }

    let userId = await this.ensureUser({ user, dbClient });
    let roleId = await this.ensureRole({ role, dbClient });
    let res = await dbClient.query(`
      DELETE FROM ${config.database.schema}.acl_role_user
      WHERE user_id = $1 AND role_id = $2
      RETURNING acl_role_user_id`,
      [userId, roleId]
    );
    return res;
  }

  /**
   * @method getRootDirectoryAcls
   * @description Get the directories that own an ACL (have a root_directory_acl row), sorted
   * by path ascending, optionally filtered by a case-insensitive POSIX regex on the directory
   * path and paginated. Directories that only inherit an ACL are not included.
   *
   * @param {Object} opts
   * @param {Object} opts.dbClient Required. database client instance
   * @param {String} [opts.regex] optional case-insensitive regex filter on directory path
   * @param {Boolean} [opts.publicOnly=false] only include directories whose ACL is public
   * @param {Number} [opts.limit=25] max rows to return
   * @param {Number} [opts.offset=0] rows to skip
   * @param {Boolean} [opts.includePermissions=false] include each directory's permissions
   *   as an array of {permission, principalType, principalName}
   *
   * @returns {Promise<Object>} {total, directories: [{directory, directoryId, public, modified, permissions?}]}
   */
  async getRootDirectoryAcls(opts={}) {
    let { dbClient, regex, includePermissions, publicOnly } = opts;
    if( !dbClient ) {
      throw new Error('dbClient is required');
    }
    let limit = opts.limit != null ? Number(opts.limit) : 25;
    let offset = opts.offset != null ? Number(opts.offset) : 0;
    const schema = config.database.schema;

    let params = [];
    let conditions = [];
    if( regex ) {
      params.push(regex);
      conditions.push(`d.fullname ~* $${params.length}`);
    }
    if( publicOnly ) {
      conditions.push('rda.public = true');
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);
    const limitIdx = params.length;
    params.push(offset);
    const offsetIdx = params.length;

    let permissionsSelect = '';
    let permissionsJoin = '';
    if( includePermissions ) {
      permissionsSelect = `, COALESCE(perms.permissions, '[]'::json) AS permissions`;
      permissionsJoin = `
        LEFT JOIN LATERAL (
          SELECT json_agg(
            json_build_object(
              'permission', p.permission,
              'principalType', p.principal_type,
              'principalName', COALESCE(r.name, u.name)
            ) ORDER BY p.principal_type, COALESCE(r.name, u.name), p.permission
          ) AS permissions
          FROM ${schema}.acl_permission p
          LEFT JOIN ${schema}.acl_role r ON p.principal_type = 'role' AND p.principal_id = r.role_id
          LEFT JOIN ${schema}.acl_user u ON p.principal_type = 'user' AND p.principal_id = u.user_id
          WHERE p.root_directory_acl_id = rda.root_directory_acl_id
        ) perms ON true`;
    }

    let res;
    try {
      res = await dbClient.query(`
        SELECT
          d.fullname AS directory,
          d.directory_id AS "directoryId",
          rda.public,
          rda.modified,
          COUNT(*) OVER() AS total
          ${permissionsSelect}
        FROM ${schema}.root_directory_acl rda
        JOIN ${schema}.directory d ON rda.directory_id = d.directory_id
        ${permissionsJoin}
        ${where}
        ORDER BY d.fullname ASC
        LIMIT $${limitIdx} OFFSET $${offsetIdx}`, params);
    } catch(e) {
      // 2201B = invalid_regular_expression
      if( e.code === '2201B' ) {
        throw new InvalidRegexError(regex, e.message);
      }
      throw e;
    }

    return {
      total: res.rows[0] ? parseInt(res.rows[0].total, 10) : 0,
      directories: res.rows.map(({total, ...r}) => r)
    };
  }

  /**
   * @method getRootDirectoryAcl
   * @description Get the root directory ACL for a specific directory.
   *
   * @param {Object} opts
   * @param {Object} opts.dbClient Required. database client instance
   * @param {String} opts.directory Required. directory ID
   * 
   * @returns {Promise<Object>} root directory acl object or null if it does not exist
   */
  async getRootDirectoryAcl(opts={}) {
    let {dbClient, directory} = opts;
    if( !dbClient || !directory ) {
      throw new Error('dbClient and directory are required');
    }
    let res = await dbClient.query(`
      SELECT rda.* 
      FROM ${config.database.schema}.directory d
      JOIN ${config.database.schema}.directory_acl da ON d.directory_id = da.directory_id
      JOIN ${config.database.schema}.root_directory_acl rda ON rda.directory_id = d.directory_id
      WHERE d.fullname = $1`, 
      [directory]
    );
    if( res.rows.length === 0 ) {
      return null;
    }
    return res.rows[0];
  }

  /**
   * @method getDirectoryAcl
   * @description Get the ACL for a specific directory, including permissions and the
   * role-or-user principal each is granted to.
   *
   * @param {Object} opts
   * @param {Object} opts.dbClient Required. database client instance
   * @param {String} opts.directory Required. directory path
   *
   * @returns {Promise<Array<Object>|null>} rows with a `permissions` array of
   *   {permission, principalType, principalName} objects, or null if the directory doesn't exist
   */
  async getDirectoryAcl(opts={}) {
    let {dbClient, directory} = opts;
    if( !dbClient || !directory ) {
      throw new Error('dbClient and directory are required');
    }

    let res = await dbClient.query(`
      SELECT
        d.fullname AS directory,
        d.directory_id,
        rd.directory_id AS root_acl_directory_id,
        rd.fullname AS root_acl_directory,
        rda.root_directory_acl_id,
        rda.public,
        json_agg(
          jsonb_build_object(
            'permission', p.permission,
            'principalType', p.principal_type,
            'principalName', COALESCE(r.name, u.name)
          )
        ) AS permissions
      FROM ${config.database.schema}.directory d
      LEFT JOIN ${config.database.schema}.directory_acl da ON d.directory_id = da.directory_id
      LEFT JOIN ${config.database.schema}.root_directory_acl rda ON da.root_directory_acl_id = rda.root_directory_acl_id
      LEFT JOIN ${config.database.schema}.directory rd ON rda.directory_id = rd.directory_id
      LEFT JOIN ${config.database.schema}.acl_permission p ON rda.root_directory_acl_id = p.root_directory_acl_id
      LEFT JOIN ${config.database.schema}.acl_role r ON p.principal_type = 'role' AND p.principal_id = r.role_id
      LEFT JOIN ${config.database.schema}.acl_user u ON p.principal_type = 'user' AND p.principal_id = u.user_id
      WHERE d.fullname = $1
      GROUP BY d.fullname, d.directory_id, rd.directory_id, rd.fullname, rda.root_directory_acl_id, rda.public
      `, [directory]);
    if( res.rows.length === 0 ) {
      return null;
    }
    return res.rows;
  }

  /**
   * @method ensureRootDirectoryAcl
   * @description Ensure a root directory ACL exists for a specific directory.  
   * If it does not exist, it will be created.  This is a helper method for setDirectoryPermission
   * ensuring that a root directory ACL exists before setting permissions.
   * 
   * @param {Object} opts
   * @param {String} opts.directory Required. directory path
   * @param {Boolean} opts.isPublic Optional. set the directory as public. default false
   * @param {Object} opts.dbClient Required. database client instance
   * @returns {Promise<Object>} object containing rootDirectoryAclId and directoryId
   */
  async ensureRootDirectoryAcl(opts={}) {
    let { dbClient, directory, isPublic } = opts;
    if( !dbClient || !directory ) {
      throw new Error('dbClient and directory are required');
    }

    let dir = await dbClient.query(`SELECT directory_id FROM ${config.database.schema}.directory WHERE fullname = $1`, [directory]);
    if( dir.rows.length === 0 ) {
      throw new Error(`Directory ${directory} does not exist`);
    }
    let directoryId = dir.rows[0].directory_id;

    let res = await dbClient.query(`
      INSERT INTO ${config.database.schema}.root_directory_acl (directory_id, public) 
      VALUES ($1, $2) 
      ON CONFLICT (directory_id) 
      DO UPDATE SET public = EXCLUDED.public,
                    modified = NOW()
      RETURNING root_directory_acl_id`, 
      [directoryId, isPublic || false]
    );
    let rootDirectoryAclId = res.rows[0].root_directory_acl_id;

    return {rootDirectoryAclId, directoryId};
  }

  /**
   * @method removeRootDirectoryAcl
   * @description Remove the root directory ACL for a specific directory.  
   * This will also remove all permissions associated with the ACL via foreign key constraints delete cascade.
   * After removing the ACL, this method will find the next parent directory with an ACL and apply it to all children
   * 
   * @param {Object} opts
   * @param {String} opts.directory Required. directory path
   * @param {Object} opts.dbClient Required. database client instance
   * @returns {Promise<void>}
   */
  async removeRootDirectoryAcl(opts={}) {
    let { dbClient, directory } = opts;
    if( !dbClient || !directory ) {
      throw new Error('dbClient and directory are required');
    }
    let res = await dbClient.query(`
      WITH dir AS (
        SELECT directory_id FROM ${config.database.schema}.directory WHERE fullname = $1
      )
      DELETE FROM ${config.database.schema}.root_directory_acl 
      WHERE directory_id = (SELECT directory_id FROM dir)
      RETURNING root_directory_acl_id`, 
      [directory]
    );
    
    // find the next parent directory with an acl and apply it to all children that do not have an explicit acl
    if( res.rows[0].root_directory_acl_id ) {
      let parentRes = await dbClient.query(`
        WITH RECURSIVE parent_dirs AS (
          SELECT d.parent_id, d.directory_id, 0 as depth
          FROM ${config.database.schema}.directory d
          WHERE d.directory_id = (SELECT directory_id FROM ${config.database.schema}.directory WHERE fullname = $1)
          UNION
          SELECT d.parent_id, d.directory_id, pd.depth + 1  as depth
          FROM ${config.database.schema}.directory d
          JOIN parent_dirs pd ON d.directory_id = pd.parent_id
        )
        SELECT rda.root_directory_acl_id
        FROM parent_dirs pd
        JOIN ${config.database.schema}.root_directory_acl rda ON pd.directory_id = rda.directory_id
        WHERE pd.depth > 0  -- Exclude the current directory itself
        ORDER BY pd.depth ASC
        LIMIT 1`, [directory]);
      if( parentRes.rows.length > 0 ) {
        let parentRootDirectoryAclId = parentRes.rows[0].root_directory_acl_id;
        let dirRes = await dbClient.query(`SELECT directory_id FROM ${config.database.schema}.directory WHERE fullname = $1`, [directory]);
        if( dirRes.rows.length > 0 ) {
          let directoryId = dirRes.rows[0].directory_id;
          await this.setDirectoryAcl({ directoryId, rootDirectoryAclId: parentRootDirectoryAclId, dbClient });
        }
      }
    }

  }

  /**
   * @method removeDirectoryPermission
   * @description Remove a permission for a principal (a role or a user) on a directory.
   * A no-op (0 rows deleted) if the principal doesn't exist or doesn't hold that grant.
   *
   * @param {Object} opts
   * @param {String} opts.directory Required. directory path
   * @param {String} opts.principal Required. role name or username, per opts.principalType
   * @param {String} [opts.principalType='role'] 'role' or 'user'
   * @param {String} opts.permission Required. permission name
   * @param {Object} opts.dbClient Required. database client instance
   * @returns {Promise<Object>} result of the delete query
   */
  async removeDirectoryPermission(opts={}) {
    let { directory, principal, permission, dbClient } = opts;
    let principalType = opts.principalType || 'role';
    if( !directory || !principal || !permission || !dbClient ) {
      throw new Error('Directory, principal, permission and dbClient are required');
    }
    if( !['role', 'user'].includes(principalType) ) {
      throw new Error(`Invalid principalType: ${principalType}. Must be one of: role, user`);
    }

    const principalTable = principalType === 'user' ? 'acl_user' : 'acl_role';
    const principalIdColumn = principalType === 'user' ? 'user_id' : 'role_id';

    let res = await dbClient.query(`
      WITH principal AS (SELECT ${principalIdColumn} AS principal_id FROM ${config.database.schema}.${principalTable} WHERE name = $2),
           dir AS (SELECT directory_id FROM ${config.database.schema}.directory WHERE fullname = $1),
           rda AS (SELECT root_directory_acl_id FROM ${config.database.schema}.root_directory_acl WHERE directory_id = (SELECT directory_id FROM dir))
      DELETE FROM ${config.database.schema}.acl_permission
      WHERE root_directory_acl_id = (SELECT root_directory_acl_id FROM rda)
        AND principal_type = $4
        AND principal_id = (SELECT principal_id FROM principal)
        AND permission = $3
      RETURNING acl_permission_id`,
      [directory, principal, permission, principalType]
    );

    return res;
  }

  /**
   * @method setDirectoryPermission
   * @description Grant a permission to a principal (a role or a user) on a directory. If the
   * principal doesn't exist, it will be created. If the directory does not have a root
   * directory ACL, one will be created.
   *
   * @param {Object} opts
   * @param {String} opts.directory Required. directory path
   * @param {String} opts.principal Required. role name or username, per opts.principalType
   * @param {String} [opts.principalType='role'] 'role' or 'user'
   * @param {String} opts.permission Required. permission name
   * @param {Object} opts.dbClient Required. database client instance
   * @returns {Promise<Object>} result of the insert query
   */
  async setDirectoryPermission(opts={}) {
    let { directory, principal, permission, dbClient } = opts;
    let principalType = opts.principalType || 'role';
    if( !directory || !principal || !permission || !dbClient ) {
      throw new Error('Directory, principal, permission and dbClient are required');
    }
    if( !['role', 'user'].includes(principalType) ) {
      throw new Error(`Invalid principalType: ${principalType}. Must be one of: role, user`);
    }

    let principalId = principalType === 'user'
      ? await this.ensureUser({ user: principal, dbClient })
      : await this.ensureRole({ role: principal, dbClient });
    let {rootDirectoryAclId, directoryId} = await this.ensureRootDirectoryAcl({ directory, dbClient, public: false });

    let res = await dbClient.query(`
      INSERT INTO ${config.database.schema}.acl_permission (root_directory_acl_id, permission, principal_type, principal_id)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (root_directory_acl_id, permission, principal_type, principal_id)
      DO UPDATE SET permission = EXCLUDED.permission
      RETURNING acl_permission_id`,
      [rootDirectoryAclId, permission, principalType, principalId]
    );
    let aclPermissionId = res.rows[0].acl_permission_id;

    return { aclPermissionId, rootDirectoryAclId, principalType, principalId, directoryId };
  }

  /**
   * @method setDirectoryAcl
   * @description Set the root directory ACL for a specific directory and recursively apply it to all child directories.
   *
   * @param {Object} opts
   * @param {String} opts.directoryId Required. directory ID to set the ACL on
   * @param {String} opts.rootDirectoryAclId Required. root directory ACL id
   * @param {Object} opts.dbClient Required. database client instance
   * @param {Boolean} opts.recurse Optional. if false, will NOT recursively apply the ACL to all child directories. 
   *                                default true
   * 
   * @returns {Promise<void>}
   */
  async setDirectoryAcl(opts={}) {
    let { rootDirectoryAclId, directoryId, dbClient } = opts;
    if( !directoryId || !rootDirectoryAclId || !dbClient ) {
      throw new Error('directoryId, rootDirectoryAclId and dbClient are required');
    }

    // check if the directory already has an explicit acl set
    let res = await dbClient.query(`
      SELECT root_directory_acl_id FROM ${config.database.schema}.directory_acl WHERE directory_id = $1 AND root_directory_acl_id = $2
    `, [directoryId, rootDirectoryAclId]);

    if( res.rows.length > 0 ) {
      this.logger.debug(`Directory ${directoryId} already has an explicit ACL set to ${rootDirectoryAclId}, skipping`);
      return res.rows[0].root_directory_acl_id;
    }

    await dbClient.query(`
      INSERT INTO ${config.database.schema}.directory_acl (directory_id, root_directory_acl_id)
      VALUES ($1, $2)
      ON CONFLICT (directory_id) 
      DO UPDATE SET 
        root_directory_acl_id = EXCLUDED.root_directory_acl_id,
        modified = NOW()`, 
      [directoryId, rootDirectoryAclId]
    );

    if( opts.recurse === false ) {
      return rootDirectoryAclId;
    }

    let children = await dbClient.query(`
      SELECT d.directory_id, rda.root_directory_acl_id
      FROM ${config.database.schema}.directory d
      LEFT JOIN ${config.database.schema}.root_directory_acl rda ON d.directory_id = rda.directory_id
      WHERE d.parent_id = $1`, [directoryId]);
    for( let child of children.rows ) {
      if( child.root_directory_acl_id ) {
        this.logger.debug(`Child directory ${child.directory_id} has explicit root_directory_acl_id, skipping`);
        continue;
      }
      await this.setDirectoryAcl({ directoryId: child.directory_id, rootDirectoryAclId, dbClient });
    }
  }

  async dumpAclState(dbClient, directory='/writable') {
    const roles = await dbClient.query(
      "SELECT * FROM caskfs.acl_user_roles_view ORDER BY \"user\", role"
    );
    const perms = await dbClient.query(
      "SELECT directory, \"user\", can_read, can_write, is_admin, acl_root_directory " +
      "FROM caskfs.directory_user_permissions_by_permission " +
      "WHERE directory LIKE $1 ORDER BY directory, \"user\"",
      [directory + '%']
    );
    const files = await dbClient.query(
      "SELECT directory_id, directory, file_id, filename FROM caskfs.file_view WHERE directory = $1 ORDER BY filename",
      [directory]
    );
    console.table(roles.rows);
    console.table(perms.rows);
    console.table(files.rows);
  }

}

const impl = new Acl();
export default impl;