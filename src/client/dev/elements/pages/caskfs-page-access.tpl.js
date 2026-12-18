import { html, css } from 'lit';
import appUrlUtils from '../../utils/appUrlUtils.js';
import config from '../../config.js';

export function styles() {
  const elementStyles = css`
    :host {
      display: block;
    }
    .access-layout {
      display: flex;
      flex-direction: column;
      gap: 1.5rem;
    }
    @media (min-width: 480px) {
      .access-layout {
        flex-direction: row;
        gap: 2rem;
      }
    }
    .access-nav {
      display: flex;
      flex-direction: row;
      gap: .5rem;
      flex-shrink: 0;
    }
    @media (min-width: 480px) {
      .access-nav {
        flex-direction: column;
        width: 160px;
        border-right: 2px dotted var(--ucd-gold, #ffbf00);
        padding-right: 1.5rem;
      }
    }
    .nav-item {
      display: block;
      text-align: left;
      background: none;
      border: none;
      border-radius: .25rem;
      padding: .6rem 1rem;
      font-weight: 700;
      font-size: 1rem;
      color: var(--ucd-blue, #022851);
      cursor: pointer;
    }
    .nav-item:hover {
      background-color: var(--ucd-blue-30, #DBEAF7);
    }
    .nav-item.active {
      background-color: var(--ucd-blue, #022851);
      color: var(--ucd-white, #fff);
    }
    .access-content {
      flex: 1;
      min-width: 0;
    }
    .access-restricted {
      margin-top: 1.5rem;
      color: var(--ucd-black-70, #4c4c4c);
    }
  `;

  return [elementStyles];
}

export function render() {
  return html`
    <div>
      <div><h1 class="page-title">Access</h1></div>
      <ol class="breadcrumbs">
        <li><a href="${appUrlUtils.fullLocation()}">Home</a></li>
        <li>Access</li>
      </ol>
      <div class="l-container u-space-mt--large">
        ${this.isAuthorized ? renderAccessAdmin.call(this) : renderRestricted.call(this)}
      </div>
    </div>
  `;
}

function renderRestricted() {
  return html`
    <div class="access-restricted">
      ${!config.aclEnabled
        ? html`<p>Access control is not enabled on this server.</p>`
        : html`<p>You do not have permission to manage users and roles.</p>`}
    </div>
  `;
}

function renderAccessAdmin() {
  return html`
    <div class="access-layout">
      <nav class="access-nav">
        <button
          class="nav-item ${this.activeTab === 'roles' ? 'active' : ''}"
          @click=${() => this._onTabClick('roles')}>
          Roles
        </button>
        <button
          class="nav-item ${this.activeTab === 'users' ? 'active' : ''}"
          @click=${() => this._onTabClick('users')}>
          Users
        </button>
        <button
          class="nav-item ${this.activeTab === 'directories' ? 'active' : ''}"
          @click=${() => this._onTabClick('directories')}>
          Directories
        </button>
      </nav>
      <div class="access-content">
        ${this.activeTab === 'directories'
          ? html`<caskfs-acl-directory-list></caskfs-acl-directory-list>`
          : renderPrincipals.call(this)}
      </div>
    </div>
  `;
}

/**
 * @description Render the Roles/Users tab content: the principal list, or the drill-down
 * relations view when a row is selected.
 * @returns {TemplateResult}
 */
function renderPrincipals() {
  if ( this.selected ) {
    return html`
      <caskfs-principal-relations
        mode=${this.activeTab === 'roles' ? 'role-members' : 'user-roles'}
        .name=${this.selected}
        @caskfs-principal-relations-back=${this._onRelationsBack}>
      </caskfs-principal-relations>
    `;
  }
  return html`
    <caskfs-principal-list
      type=${this.activeTab === 'roles' ? 'role' : 'user'}
      @caskfs-principal-list-select=${this._onListSelect}>
    </caskfs-principal-list>
  `;
}
