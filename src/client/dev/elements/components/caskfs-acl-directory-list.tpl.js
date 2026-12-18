import { html, css } from 'lit';
import formStyles from '@ucd-lib/theme-sass/1_base_html/_forms.css.js';
import buttonStyles from '@ucd-lib/theme-sass/2_base_class/_buttons.css.js';
import '@ucd-lib/theme-elements/brand/ucd-theme-pagination/ucd-theme-pagination.js';
import appUrlUtils from '../../utils/appUrlUtils.js';

export function styles() {
  const elementStyles = css`
    :host {
      display: block;
    }
    [hidden] {
      display: none !important;
    }
    .search-row {
      display: flex;
      gap: .5rem;
      margin-bottom: 1rem;
      align-items: center;
    }
    .search-row input[type="text"] {
      flex: 1;
    }
    .public-only {
      display: flex;
      align-items: center;
      gap: .35rem;
      white-space: nowrap;
      margin: 0;
      cursor: pointer;
    }
    .public-only input {
      margin: 0;
    }
    .intro {
      color: var(--ucd-black-60, #666);
      font-size: .9rem;
      margin: 0 0 1rem;
    }
    .directory-rows {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .directory-row {
      display: flex;
      align-items: center;
      gap: .5rem;
      padding: .3rem 0;
      border-bottom: 1px solid var(--ucd-black-20, #e5e5e5);
    }
    .row-name {
      flex: 1;
      min-width: 0;
      overflow-wrap: anywhere;
      font-weight: bold;
      color: var(--ucd-blue, #022851);
      padding: .25rem 0;
    }
    .public-icon {
      color: var(--ucd-green-100, #1B5E20);
      --cork-icon-size: 1rem;
    }
    .error-message {
      color: var(--ucd-red-100, #c10230);
      padding: .5rem 0;
    }
    .no-contents {
      color: var(--ucd-black-60, #666);
      padding: .5rem 0;
    }
  `;

  return [
    formStyles,
    buttonStyles,
    elementStyles
  ];
}

export function render() {
  return html`
    <p class="intro">
      Directories with an ACL set directly on them. Subdirectories inherit these rules unless
      they have their own ACL applied.  Directories with no ACL set are not shown here.
    </p>
    <div class="search-row">
      <input
        type="text"
        placeholder="Filter by path (regex, case-insensitive)..."
        aria-label="Filter directories by path regex"
        .value=${this.regex}
        @input=${this._onRegexInput}
      />
      <label class="public-only">
        <input
          type="checkbox"
          .checked=${this.publicOnly}
          @change=${this._onPublicOnlyChange}
        />
        Public only
      </label>
    </div>

    <div class="error-message" ?hidden=${!this.errorMessage}>${this.errorMessage}</div>

    <div ?hidden=${!this.items.length}>
      <ul class="directory-rows">
        ${this.items.map(item => html`
          <li class="directory-row">
            <a class="row-name" href=${appUrlUtils.fullLocation(`/directory${item.directory}`)}>${item.directory}</a>
            ${item.public ? html`
              <cork-icon
                class="public-icon"
                icon="fas.globe"
                title="Publicly readable without authentication">
              </cork-icon>
            ` : ''}
            <cork-icon-button
              icon="fas.user-shield"
              basic
              title="Manage Access: ${item.directory}"
              link-aria-label="Manage Access: ${item.directory}"
              @click=${() => this._onManageAccessClick(item.directory)}>
            </cork-icon-button>
          </li>
        `)}
      </ul>
      <ucd-theme-pagination
        current-page=${this.page}
        max-pages=${this.maxPages}
        ellipses
        xs-screen
        @page-change=${this._onPageChange}
      ></ucd-theme-pagination>
    </div>

    <div ?hidden=${this.items.length || this.loading || this.errorMessage} class="no-contents">
      No ${this.publicOnly ? 'public ' : ''}directory ACLs found${this.regex ? ` matching "${this.regex}"` : ''}.
    </div>
  `;
}
