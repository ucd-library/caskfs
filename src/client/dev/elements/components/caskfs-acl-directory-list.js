import { LitElement, html } from 'lit';
import {render, styles} from "./caskfs-acl-directory-list.tpl.js";
import { LitCorkUtils, Mixin } from '@ucd-lib/cork-app-utils';
import { MainDomElement } from "@ucd-lib/theme-elements/utils/mixins/main-dom-element.js";
import './caskfs-acl-form.js';

const PAGE_SIZE = 25;

/**
 * @description Searchable/paginated list of directories that own an ACL, for the Access
 * page's Directories tab. The search input is a case-insensitive regex on the directory path,
 * and a "Public only" checkbox limits results to public directories; results are sorted by
 * path ascending. Each row shows a public icon when the directory is
 * publicly readable, and a Manage Access button that opens caskfs-acl-form in a modal. Reloads
 * whenever any directory ACL changes (caskfs-directory-acl-changed) so edits made in the modal,
 * including removing the ACL entirely, are reflected in the list.
 */
export default class CaskfsAclDirectoryList extends Mixin(LitElement)
  .with(LitCorkUtils, MainDomElement) {

  static get properties() {
    return {
      regex: { state: true },
      publicOnly: { state: true },
      page: { state: true },
      total: { state: true },
      items: { state: true },
      loading: { state: true },
      errorMessage: { state: true }
    }
  }

  static get styles() {
    return styles();
  }

  constructor() {
    super();
    this.render = render.bind(this);
    this.regex = '';
    this.publicOnly = false;
    this.page = 1;
    this.total = 0;
    this.items = [];
    this.loading = false;
    this.errorMessage = '';

    this._injectModel('AppStateModel', 'AclModel');

    this._onAclChanged = this._onAclChanged.bind(this);
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('caskfs-directory-acl-changed', this._onAclChanged);
    this._load();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener('caskfs-directory-acl-changed', this._onAclChanged);
    if ( this.searchTimeout ) clearTimeout(this.searchTimeout);
  }

  /**
   * @description Total number of pages for the current result set
   * @returns {Number}
   */
  get maxPages() {
    return Math.max(1, Math.ceil(this.total / PAGE_SIZE));
  }

  /**
   * @description Load the current page of directory ACLs for the current regex filter.
   * A 400 response means the regex is invalid, which is shown inline rather than as a toast.
   * @returns {Promise<void>}
   */
  async _load() {
    this.loading = true;
    const opts = { regex: this.regex || undefined, publicOnly: this.publicOnly || undefined, limit: PAGE_SIZE, offset: (this.page - 1) * PAGE_SIZE };
    const res = await this.AclModel.getDirectoryAcls(opts, { errorSettings: { suppressError: true } });
    this.loading = false;

    if ( res.state !== 'loaded' ) {
      this.items = [];
      this.total = 0;
      const status = res.error?.response?.status;
      this.errorMessage = status === 400
        ? `Invalid regular expression: "${this.regex}"`
        : 'Unable to list directory ACLs.';
      return;
    }

    this.errorMessage = '';
    this.total = res.payload.total;
    this.items = res.payload.directories;

    // the ACL that was on the last page may have been removed
    if ( !this.items.length && this.page > 1 ) {
      this.page = this.maxPages;
      await this._load();
    }
  }

  /**
   * @description Debounced handler for the regex filter input
   * @param {InputEvent} e
   */
  _onRegexInput(e) {
    this.regex = e.target.value;
    if ( this.searchTimeout ) clearTimeout(this.searchTimeout);
    this.searchTimeout = setTimeout(() => {
      this.page = 1;
      this._load();
    }, 300);
  }

  /**
   * @description Toggle the "Public only" filter and reload from the first page
   * @param {Event} e - checkbox change event
   */
  _onPublicOnlyChange(e) {
    this.publicOnly = e.target.checked;
    this.page = 1;
    this._load();
  }

  /**
   * @description Handle a page change from the pagination element
   * @param {CustomEvent} e - page-change event
   */
  _onPageChange(e) {
    this.page = e.detail.page;
    this._load();
  }

  /**
   * @description Reload the list after any directory ACL changes elsewhere (e.g. the modal)
   */
  _onAclChanged() {
    this._load();
  }

  /**
   * @description Open the Manage Access modal for a directory
   * @param {String} directory - directory path
   */
  _onManageAccessClick(directory) {
    this.AppStateModel.showDialogModal({
      title: `Manage Access: ${directory}`,
      content: () => html`<caskfs-acl-form .directory=${directory}></caskfs-acl-form>`,
      fullWidth: true,
      actions: [{text: 'Close', value: 'dismiss', invert: true, color: 'secondary'}]
    });
  }

}

customElements.define('caskfs-acl-directory-list', CaskfsAclDirectoryList);
