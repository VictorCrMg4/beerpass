/**
 * Editor Inteligente de Tablas para Puente
 * - Inicia en blanco y empieza directamente desde la fila 1 (sin cabeceras editables)
 * - Pega desde Excel / Google Sheets conservando filas, columnas y formato (HTML + TSV)
 * - Copia fácil con TSV + HTML formateado para volver a pegar en hojas de cálculo
 * - Respeta visualViewport en iPhone Safari
 */
(function(global) {
  'use strict';

  class SmartTableEditor {
    constructor() {
      this.modal = null;
      this.rows = [];
      this.cellStyles = [];
      this.columnTypes = [];
      this.onSaveCallback = null;
      this.activeCell = null;
      this.resetBlank(4, 4);
      this.initModalDOM();
      this.setupViewportHandler();
    }

    getColCount() {
      return this.columnTypes.length || (this.rows[0] ? this.rows[0].length : 4);
    }

    getColumnLabel(index) {
      let label = '';
      let n = index;
      while (n >= 0) {
        label = String.fromCharCode(65 + (n % 26)) + label;
        n = Math.floor(n / 26) - 1;
      }
      return label;
    }

    resetBlank(cols = 4, rows = 4) {
      this.rows = new Array(rows).fill(null).map(() => new Array(cols).fill(''));
      this.cellStyles = new Array(rows).fill(null).map(() => new Array(cols).fill(null).map(() => ({})));
      this.columnTypes = new Array(cols).fill('text');
    }

    isGridBlank() {
      for (const row of this.rows) {
        if (row.some(c => String(c || '').trim() !== '')) return false;
      }
      return true;
    }

    initModalDOM() {
      const modal = document.createElement('div');
      modal.className = 'modal-backdrop table-editor-modal';
      modal.id = 'table-editor-modal';
      modal.innerHTML = `
        <div class="modal-dialog table-editor-dialog">
          <div class="modal-header">
            <div class="modal-title-wrap">
              <span class="modal-badge-accent">TABLA</span>
              <h3 class="modal-title">Celdas</h3>
            </div>
            <div class="modal-actions-top">
              <button type="button" class="btn-ghost" id="btn-editor-paste" title="Pegar desde portapapeles">
                <span>📥</span> Pegar
              </button>
              <button type="button" class="btn-ghost btn-copy-tsv" id="btn-editor-copy-tsv" title="Copiar celdas con formato y TSV">
                <span class="btn-icon">📋</span> Copiar
              </button>
              <button type="button" class="btn-ghost btn-export-csv" id="btn-editor-export-csv" title="Descargar CSV">
                .csv
              </button>
              <button type="button" class="btn-icon-close" id="btn-editor-close">✕</button>
            </div>
          </div>

          <div class="table-editor-body" id="table-editor-body">
            <div class="table-col-controls">
              <button type="button" class="btn-table-control" id="btn-clear-grid" title="Dejar en blanco">Vaciar</button>
              <span class="table-meta-hint">Autoajustable · Pega directo desde Excel o CSV</span>
            </div>

            <div class="table-grid-scroll" id="table-grid-scroll" tabindex="0">
              <table class="smart-table" id="smart-grid-table">
                <thead id="smart-grid-thead"></thead>
                <tbody id="smart-grid-tbody"></tbody>
              </table>
            </div>
          </div>

          <div class="modal-footer table-editor-footer">
            <button type="button" class="btn-secondary" id="btn-editor-cancel">Cancelar</button>
            <button type="button" class="btn-primary" id="btn-editor-send">
              <span class="btn-label">Pasar al puente</span> ↗
            </button>
          </div>
        </div>
      `;
      document.body.appendChild(modal);
      this.modal = modal;

      modal.querySelector('#btn-editor-close').addEventListener('click', () => this.close());
      modal.querySelector('#btn-editor-cancel').addEventListener('click', () => this.close());
      modal.querySelector('#btn-clear-grid').addEventListener('click', () => {
        this.resetBlank(4, 4);
        this.render();
      });
      modal.querySelector('#btn-editor-paste').addEventListener('click', () => this.pasteFromClipboardAPI());
      modal.querySelector('#btn-editor-copy-tsv').addEventListener('click', () => this.copyFormattedAndTSV());
      modal.querySelector('#btn-editor-export-csv').addEventListener('click', () => this.exportCSV());
      modal.querySelector('#btn-editor-send').addEventListener('click', () => this.sendTable());

      // Interceptar pegado tabular en cualquier parte del editor
      modal.querySelector('#table-editor-body').addEventListener('paste', (e) => {
        const parsed = SmartTableEditor.parseClipboardData(e.clipboardData || window.clipboardData);
        if (!parsed) return;
        e.preventDefault();
        this.applyPastedTable(parsed, e.target);
      });
    }

    setupViewportHandler() {
      if (!window.visualViewport) return;

      const onResize = () => {
        if (!this.modal || !this.modal.classList.contains('active')) return;
        const dialog = this.modal.querySelector('.table-editor-dialog');
        const viewportHeight = window.visualViewport.height;
        const offsetTop = window.visualViewport.offsetTop;

        dialog.style.maxHeight = `${viewportHeight - 20}px`;
        dialog.style.top = `${offsetTop + 10}px`;

        if (this.activeCell) {
          setTimeout(() => {
            this.activeCell.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }, 80);
        }
      };

      window.visualViewport.addEventListener('resize', onResize);
      window.visualViewport.addEventListener('scroll', onResize);
    }

    open(data = null, onSave = null) {
      this.onSaveCallback = onSave;
      if (data && Array.isArray(data.rows)) {
        // Compatibilidad si llegaran cabeceras previas no vacías
        const hasLegacyHeaders = Array.isArray(data.headers) && data.headers.some(h => String(h || '').trim() !== '');
        if (hasLegacyHeaders) {
          this.rows = [JSON.parse(JSON.stringify(data.headers)), ...JSON.parse(JSON.stringify(data.rows))];
          const legacyHStyles = Array.isArray(data.headerStyles) ? data.headerStyles : data.headers.map(() => ({}));
          const legacyRStyles = Array.isArray(data.cellStyles) ? data.cellStyles : data.rows.map(r => r.map(() => ({})));
          this.cellStyles = [JSON.parse(JSON.stringify(legacyHStyles)), ...JSON.parse(JSON.stringify(legacyRStyles))];
        } else {
          this.rows = JSON.parse(JSON.stringify(data.rows));
          this.cellStyles = data.cellStyles
            ? JSON.parse(JSON.stringify(data.cellStyles))
            : this.rows.map(r => r.map(() => ({})));
        }
        const cols = Math.max(1, ...this.rows.map(r => r.length));
        this.rows.forEach((r, idx) => {
          while (r.length < cols) r.push('');
          if (!this.cellStyles[idx]) this.cellStyles[idx] = [];
          while (this.cellStyles[idx].length < cols) this.cellStyles[idx].push({});
        });
        this.columnTypes = new Array(cols).fill('text');
      } else {
        this.resetBlank(4, 4);
      }
      this.detectColumnTypes();
      this.render();
      this.modal.classList.add('active');
      document.body.classList.add('modal-open');
    }

    close() {
      this.modal.classList.remove('active');
      document.body.classList.remove('modal-open');
      const dialog = this.modal.querySelector('.table-editor-dialog');
      dialog.style.maxHeight = '';
      dialog.style.top = '';
    }

    async pasteFromClipboardAPI() {
      try {
        if (navigator.clipboard && navigator.clipboard.read) {
          const items = await navigator.clipboard.read();
          let html = '';
          let text = '';
          for (const item of items) {
            if (item.types.includes('text/html')) {
              const blob = await item.getType('text/html');
              html = await blob.text();
            }
            if (item.types.includes('text/plain')) {
              const blob = await item.getType('text/plain');
              text = await blob.text();
            }
          }
          const parsed = SmartTableEditor.parseRawParts(html, text);
          if (parsed) {
            this.applyPastedTable(parsed, this.activeCell);
            this.pulseButton('#btn-editor-paste', 'Pegado');
            return;
          }
        } else if (navigator.clipboard && navigator.clipboard.readText) {
          const text = await navigator.clipboard.readText();
          const parsed = SmartTableEditor.parseRawParts('', text);
          if (parsed) {
            this.applyPastedTable(parsed, this.activeCell);
            this.pulseButton('#btn-editor-paste', 'Pegado');
            return;
          }
        }
      } catch (err) {
        // Fallback silencioso a Ctrl+V
      }
      const gridScroll = this.modal.querySelector('#table-grid-scroll');
      if (gridScroll) gridScroll.focus();
      this.pulseButton('#btn-editor-paste', 'Usa Ctrl+V / Pegar');
    }

    applyPastedTable(parsed, targetEl) {
      const { rows, cellStyles } = parsed;
      if (!rows || rows.length === 0) return;

      const isCellInput = targetEl && targetEl.classList && targetEl.classList.contains('cell-input');

      // Si la rejilla está en blanco, cargar desde la fila 1 (índice 0)
      if (this.isGridBlank() || !isCellInput) {
        const cols = Math.max(1, ...rows.map(r => r.length));
        this.rows = rows.map(r => {
          const copy = [...r];
          while (copy.length < cols) copy.push('');
          return copy;
        });
        this.cellStyles = (cellStyles || rows.map(r => r.map(() => ({})))).map(sr => {
          const copy = sr.map(s => ({ ...s }));
          while (copy.length < cols) copy.push({});
          return copy;
        });
        this.columnTypes = new Array(cols).fill('text');
        this.detectColumnTypes();
        this.render();
        return;
      }

      // Insertar desde celda específica (r, c)
      const startRow = parseInt(targetEl.dataset.row, 10) || 0;
      const startCol = parseInt(targetEl.dataset.col, 10) || 0;
      const pastedCols = Math.max(1, ...rows.map(r => r.length));
      const neededCols = startCol + pastedCols;

      while (this.getColCount() < neededCols) {
        this.rows.forEach(r => r.push(''));
        this.cellStyles.forEach(sr => sr.push({}));
        this.columnTypes.push('text');
      }

      const neededRows = startRow + rows.length;
      while (this.rows.length < neededRows) {
        this.rows.push(new Array(this.getColCount()).fill(''));
        this.cellStyles.push(new Array(this.getColCount()).fill(null).map(() => ({})));
      }

      for (let r = 0; r < rows.length; r++) {
        for (let c = 0; c < rows[r].length; c++) {
          this.rows[startRow + r][startCol + c] = rows[r][c];
          this.cellStyles[startRow + r][startCol + c] = (cellStyles && cellStyles[r] && cellStyles[r][c])
            ? { ...cellStyles[r][c] }
            : {};
        }
      }

      this.detectColumnTypes();
      this.render();
    }

    detectColumnTypes() {
      const cols = this.getColCount();
      this.columnTypes = new Array(cols).fill('text').map((_, colIdx) => {
        let isNumeric = true;
        let count = 0;
        for (const row of this.rows) {
          const val = (row[colIdx] || '').trim();
          if (val === '') continue;
          count++;
          const cleaned = val.replace(/[$€£,\s]/g, '');
          if (!/^-?\d+(?:\.\d+)?%?$/.test(cleaned)) {
            isNumeric = false;
            break;
          }
        }
        return (count > 0 && isNumeric) ? 'decimal' : 'text';
      });
    }

    buildInlineStyleAttr(styleObj) {
      if (!styleObj) return '';
      const parts = [];
      if (styleObj.bold) parts.push('font-weight:700');
      if (styleObj.italic) parts.push('font-style:italic');
      if (styleObj.align) parts.push(`text-align:${styleObj.align}`);
      if (styleObj.bg) parts.push(`background-color:${styleObj.bg}`);
      if (styleObj.color) parts.push(`color:${styleObj.color}`);
      return parts.join(';');
    }

    render() {
      const thead = this.modal.querySelector('#smart-grid-thead');
      const tbody = this.modal.querySelector('#smart-grid-tbody');
      const cols = this.getColCount();

      // Barra superior solo con letras de columna (A, B, C...) y toggle Aa/123 (sin cabeceras editables)
      let headerHtml = '<tr><th class="th-corner"></th>';
      for (let colIdx = 0; colIdx < cols; colIdx++) {
        const isNum = this.columnTypes[colIdx] === 'decimal';
        const colLetter = this.getColumnLabel(colIdx);
        headerHtml += `
          <th class="th-col ${isNum ? 'th-num' : ''}">
            <div class="col-head-wrap">
              <span class="col-letter-label">${colLetter}</span>
              <button type="button" tabindex="-1" class="btn-toggle-type ${isNum ? 'active' : ''}" data-col="${colIdx}" title="Alternar teclado decimal / texto">
                ${isNum ? '123' : 'Aa'}
              </button>
            </div>
          </th>`;
      }
      headerHtml += '</tr>';
      thead.innerHTML = headerHtml;

      // Filas empezando desde el 1
      let bodyHtml = '';
      this.rows.forEach((row, rowIdx) => {
        bodyHtml += `<tr><td class="td-row-idx">${rowIdx + 1}</td>`;
        for (let colIdx = 0; colIdx < cols; colIdx++) {
          const isNum = this.columnTypes[colIdx] === 'decimal';
          const val = row[colIdx] !== undefined ? row[colIdx] : '';
          const inputMode = isNum ? 'inputmode="decimal"' : 'inputmode="text"';
          const cellStyle = this.cellStyles[rowIdx] && this.cellStyles[rowIdx][colIdx];
          const st = this.buildInlineStyleAttr(cellStyle);
          bodyHtml += `
            <td class="td-cell ${isNum ? 'td-num' : ''}">
              <input type="text" class="cell-input ${isNum ? 'tabular-nums' : ''}" 
                     style="${st}"
                     ${inputMode} 
                     value="${this.escapeAttr(val)}" 
                     data-row="${rowIdx}" 
                     data-col="${colIdx}" />
            </td>`;
        }
        bodyHtml += '</tr>';
      });
      tbody.innerHTML = bodyHtml;

      thead.querySelectorAll('.btn-toggle-type').forEach(btn => {
        btn.addEventListener('click', (e) => {
          const col = parseInt(e.currentTarget.dataset.col, 10);
          this.columnTypes[col] = this.columnTypes[col] === 'decimal' ? 'text' : 'decimal';
          this.render();
        });
      });

      tbody.querySelectorAll('.cell-input').forEach(input => {
        input.addEventListener('focus', (e) => { this.activeCell = e.target; });
        input.addEventListener('input', (e) => {
          const row = parseInt(e.target.dataset.row, 10);
          const col = parseInt(e.target.dataset.col, 10);
          if (!this.rows[row]) this.rows[row] = [];
          this.rows[row][col] = e.target.value;

          // Autoajuste: si escribe en la última fila o última columna, añadir espacio automáticamente
          let needsRender = false;
          if (e.target.value !== '') {
            if (row === this.rows.length - 1) {
              const colsCount = this.getColCount();
              this.rows.push(new Array(colsCount).fill(''));
              this.cellStyles.push(new Array(colsCount).fill(null).map(() => ({})));
              needsRender = true;
            }
            if (col === this.getColCount() - 1) {
              this.rows.forEach(r => r.push(''));
              this.cellStyles.forEach(sr => sr.push({}));
              this.columnTypes.push('text');
              needsRender = true;
            }
          }
          if (needsRender) {
            this.render();
            const nextInput = this.modal.querySelector(`.cell-input[data-row="${row}"][data-col="${col}"]`);
            if (nextInput) {
              nextInput.focus();
              const len = nextInput.value.length;
              nextInput.setSelectionRange(len, len);
            }
          }
        });
      });
    }

    addRow() {
      const cols = this.getColCount();
      this.rows.push(new Array(cols).fill(''));
      this.cellStyles.push(new Array(cols).fill(null).map(() => ({})));
      this.render();
    }

    removeRow() {
      if (this.rows.length > 1) {
        this.rows.pop();
        this.cellStyles.pop();
        this.render();
      }
    }

    addColumn() {
      this.rows.forEach(r => r.push(''));
      this.cellStyles.forEach(sr => sr.push({}));
      this.columnTypes.push('text');
      this.render();
    }

    removeColumn() {
      if (this.getColCount() > 1) {
        this.rows.forEach(r => r.pop());
        this.cellStyles.forEach(sr => sr.pop());
        this.columnTypes.pop();
        this.render();
      }
    }

    escapeAttr(str) {
      if (str === null || str === undefined) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }

    static escapeDelimited(val, delimiter) {
      if (val === null || val === undefined) return '';
      const str = String(val);
      const needQuotes = str.includes(delimiter) || str.includes('"') || str.includes('\n') || str.includes('\r');
      if (needQuotes) {
        return `"${str.replace(/"/g, '""')}"`;
      }
      return str;
    }

    static getNormalizedRows(tableData) {
      if (!tableData) return [];
      const hasLegacyHeaders = Array.isArray(tableData.headers) && tableData.headers.some(h => String(h || '').trim() !== '');
      return hasLegacyHeaders ? [tableData.headers, ...(tableData.rows || [])] : (tableData.rows || []);
    }

    static getNormalizedStyles(tableData) {
      if (!tableData) return [];
      const hasLegacyHeaders = Array.isArray(tableData.headers) && tableData.headers.some(h => String(h || '').trim() !== '');
      if (hasLegacyHeaders) {
        const hStyles = tableData.headerStyles || tableData.headers.map(() => ({}));
        return [hStyles, ...(tableData.cellStyles || [])];
      }
      return tableData.cellStyles || [];
    }

    static buildTSV(rows) {
      const cols = Math.max(0, ...rows.map(r => r.length));
      if (cols === 0) return '';
      return rows
        .map(row => {
          const cells = [];
          for (let i = 0; i < cols; i++) {
            cells.push(SmartTableEditor.escapeDelimited(row[i] || '', '\t'));
          }
          return cells.join('\t');
        })
        .join('\n');
    }

    static buildHTMLTable(tableData) {
      const rows = SmartTableEditor.getNormalizedRows(tableData);
      const cellStyles = SmartTableEditor.getNormalizedStyles(tableData);
      const columnTypes = tableData.columnTypes || [];
      const cols = Math.max(0, ...rows.map(r => r.length));
      const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

      const styleToCss = (st, fallbackAlign) => {
        const css = ['border:1px solid #d0d7de', 'padding:4px 8px'];
        if (st && st.bold) css.push('font-weight:bold');
        if (st && st.italic) css.push('font-style:italic');
        if (st && st.align) css.push(`text-align:${st.align}`);
        else if (fallbackAlign) css.push(`text-align:${fallbackAlign}`);
        if (st && st.bg) css.push(`background-color:${st.bg}`);
        if (st && st.color) css.push(`color:${st.color}`);
        return css.join(';');
      };

      let html = '<table style="border-collapse:collapse;"><tbody>';
      rows.forEach((row, r) => {
        html += '<tr>';
        for (let c = 0; c < cols; c++) {
          const st = cellStyles[r] && cellStyles[r][c];
          const css = styleToCss(st, columnTypes[c] === 'decimal' ? 'right' : 'left');
          html += `<td style="${css}">${esc(row[c] || '')}</td>`;
        }
        html += '</tr>';
      });
      html += '</tbody></table>';
      return html;
    }

    static async copyTableToClipboard(tableData) {
      const rows = SmartTableEditor.getNormalizedRows(tableData);
      const tsv = tableData.tsv || SmartTableEditor.buildTSV(rows);
      const html = SmartTableEditor.buildHTMLTable(tableData);

      try {
        if (navigator.clipboard && window.ClipboardItem) {
          const item = new ClipboardItem({
            'text/plain': new Blob([tsv], { type: 'text/plain' }),
            'text/html': new Blob([html], { type: 'text/html' })
          });
          await navigator.clipboard.write([item]);
          return true;
        }
      } catch (e) {
        // Fallback a texto plano TSV
      }

      try {
        await navigator.clipboard.writeText(tsv);
        return true;
      } catch (err) {
        const textarea = document.createElement('textarea');
        textarea.value = tsv;
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
        return true;
      }
    }

    getTrimmedRowsAndStyles() {
      const trimmedRows = this.rows.map(r => [...r]);
      while (trimmedRows.length > 1 && trimmedRows[trimmedRows.length - 1].every(c => String(c || '').trim() === '')) {
        trimmedRows.pop();
      }
      const trimmedStyles = this.cellStyles.slice(0, trimmedRows.length).map(sr => sr.map(s => ({ ...s })));
      return { trimmedRows, trimmedStyles };
    }

    toTSV() {
      const { trimmedRows } = this.getTrimmedRowsAndStyles();
      return SmartTableEditor.buildTSV(trimmedRows);
    }

    toCSV() {
      const { trimmedRows } = this.getTrimmedRowsAndStyles();
      const cols = this.getColCount();
      return trimmedRows
        .map(row => {
          const cells = [];
          for (let i = 0; i < cols; i++) {
            cells.push(SmartTableEditor.escapeDelimited(row[i] || '', ','));
          }
          return cells.join(',');
        })
        .join('\r\n');
    }

    async copyFormattedAndTSV() {
      const { trimmedRows, trimmedStyles } = this.getTrimmedRowsAndStyles();
      const tableData = {
        rows: trimmedRows,
        cellStyles: trimmedStyles,
        columnTypes: this.columnTypes,
        tsv: SmartTableEditor.buildTSV(trimmedRows)
      };
      await SmartTableEditor.copyTableToClipboard(tableData);
      this.pulseButton('#btn-editor-copy-tsv', '¡Copiado!');
    }

    pulseButton(selector, text) {
      const btn = this.modal.querySelector(selector);
      if (!btn) return;
      const originalText = btn.innerHTML;
      btn.style.boxShadow = '0 0 0 2px #FF4D00';
      btn.innerHTML = `<span class="btn-icon">✓</span> ${text}`;
      setTimeout(() => {
        btn.style.boxShadow = '';
        btn.innerHTML = originalText;
      }, 1200);
    }

    exportCSV() {
      const csv = this.toCSV();
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.setAttribute('href', url);
      link.setAttribute('download', `puente-tabla-${Date.now()}.csv`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    }

    sendTable() {
      const { trimmedRows, trimmedStyles } = this.getTrimmedRowsAndStyles();
      const tableData = {
        rows: trimmedRows,
        cellStyles: trimmedStyles,
        columnTypes: [...this.columnTypes],
        tsv: SmartTableEditor.buildTSV(trimmedRows)
      };
      if (this.onSaveCallback) {
        this.onSaveCallback(tableData);
      }
      this.close();
    }

    // ========================================================================
    // Parsers de Portapapeles (HTML Table de Excel/Sheets + TSV RFC)
    // ========================================================================
    static parseClipboardData(clipboardData) {
      if (!clipboardData) return null;
      const html = clipboardData.getData('text/html') || '';
      const text = clipboardData.getData('text/plain') || clipboardData.getData('text') || '';
      return SmartTableEditor.parseRawParts(html, text);
    }

    static parseRawParts(html, text) {
      if (html && /<table[\s>]/i.test(html)) {
        const htmlParsed = SmartTableEditor.parseHTMLTable(html);
        if (htmlParsed) return htmlParsed;
      }
      return SmartTableEditor.parseTabularText(text);
    }

    static normalizeBgColor(bg) {
      if (!bg) return '';
      const lower = bg.trim().toLowerCase();
      if (!lower || lower === 'transparent' || lower === 'none' || lower === 'white' ||
          lower === '#fff' || lower === '#ffffff' || lower === 'rgb(255, 255, 255)' ||
          lower === 'rgba(0, 0, 0, 0)') {
        return '';
      }
      return bg;
    }

    static normalizeTextColor(color) {
      if (!color) return '';
      const lower = color.trim().toLowerCase();
      if (!lower || lower === 'black' || lower === '#000' || lower === '#000000' ||
          lower === 'rgb(0, 0, 0)' || lower === 'windowtext') {
        return '';
      }
      return color;
    }

    static parseHTMLTable(html) {
      try {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const table = doc.querySelector('table');
        if (!table) return null;

        const trList = Array.from(table.querySelectorAll('tr'));
        if (trList.length === 0) return null;

        const rawMatrix = [];
        const styleMatrix = [];

        for (const tr of trList) {
          const cells = Array.from(tr.children).filter(el => el.tagName === 'TD' || el.tagName === 'TH');
          if (cells.length === 0) continue;

          const rowVals = [];
          const rowStyles = [];

          for (const cell of cells) {
            const text = (cell.innerText || cell.textContent || '').replace(/\u00a0/g, ' ').trim();
            const fontWeight = cell.style.fontWeight || '';
            const isBold = cell.tagName === 'TH' ||
                           fontWeight === 'bold' ||
                           parseInt(fontWeight, 10) >= 600 ||
                           !!cell.querySelector('b, strong');
            const isItalic = cell.style.fontStyle === 'italic' || !!cell.querySelector('i, em');

            let align = (cell.style.textAlign || cell.getAttribute('align') || '').toLowerCase();
            if (!['left', 'center', 'right'].includes(align)) align = '';

            let bg = SmartTableEditor.normalizeBgColor(cell.style.backgroundColor || cell.getAttribute('bgcolor') || '');
            let color = SmartTableEditor.normalizeTextColor(cell.style.color || '');
            if (bg && !color && /rgb\(\s*2\d\d|#[c-f][0-9a-f]/i.test(bg)) {
              color = '#111111';
            }

            const span = Math.max(1, parseInt(cell.getAttribute('colspan'), 10) || 1);
            const cellStyle = {};
            if (isBold) cellStyle.bold = true;
            if (isItalic) cellStyle.italic = true;
            if (align) cellStyle.align = align;
            if (bg) cellStyle.bg = bg;
            if (color) cellStyle.color = color;

            if (!cellStyle.color && cell.querySelector('span[style]')) {
              const sp = cell.querySelector('span[style]');
              const spColor = SmartTableEditor.normalizeTextColor(sp.style.color);
              if (spColor) cellStyle.color = spColor;
            }

            rowVals.push(text);
            rowStyles.push(cellStyle);
            for (let s = 1; s < span; s++) {
              rowVals.push('');
              rowStyles.push({});
            }
          }

          rawMatrix.push(rowVals);
          styleMatrix.push(rowStyles);
        }

        if (rawMatrix.length === 0) return null;
        const maxCols = Math.max(...rawMatrix.map(r => r.length));
        if (maxCols === 0) return null;

        for (let i = 0; i < rawMatrix.length; i++) {
          while (rawMatrix[i].length < maxCols) {
            rawMatrix[i].push('');
            styleMatrix[i].push({});
          }
        }

        return {
          rows: rawMatrix,
          cellStyles: styleMatrix
        };
      } catch (e) {
        return null;
      }
    }

    static parseTSVMatrix(text) {
      const rows = [];
      let currentRow = [];
      let currentVal = '';
      let inQuotes = false;

      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const next = text[i + 1];

        if (inQuotes) {
          if (ch === '"' && next === '"') {
            currentVal += '"';
            i++;
          } else if (ch === '"') {
            inQuotes = false;
          } else {
            currentVal += ch;
          }
        } else {
          if (ch === '"' && currentVal === '') {
            inQuotes = true;
          } else if (ch === '\t') {
            currentRow.push(currentVal.trim());
            currentVal = '';
          } else if (ch === '\r' && next === '\n') {
            currentRow.push(currentVal.trim());
            rows.push(currentRow);
            currentRow = [];
            currentVal = '';
            i++;
          } else if (ch === '\n' || ch === '\r') {
            currentRow.push(currentVal.trim());
            rows.push(currentRow);
            currentRow = [];
            currentVal = '';
          } else {
            currentVal += ch;
          }
        }
      }

      if (currentVal !== '' || currentRow.length > 0) {
        currentRow.push(currentVal.trim());
        rows.push(currentRow);
      }

      return rows.filter(r => r.length > 1 || (r.length === 1 && r[0] !== ''));
    }

    static parseTabularText(text) {
      if (!text || typeof text !== 'string') return null;
      const lines = text.split(/\r?\n/).filter(l => l.length > 0);
      if (lines.length === 0) return null;

      // Solo considerar tabla si hay tabulaciones internas (no solo indentación al inicio de línea)
      const linesWithInternalTabs = lines.filter(l => l.trim().includes('\t'));
      if (linesWithInternalTabs.length === 0) return null;

      const rawMatrix = SmartTableEditor.parseTSVMatrix(text);
      if (rawMatrix.length === 0) return null;

      const maxCols = Math.max(...rawMatrix.map(r => r.length));
      if (maxCols < 2 && rawMatrix.length < 2) return null;

      const normalized = rawMatrix.map(r => {
        const copy = [...r];
        while (copy.length < maxCols) copy.push('');
        return copy;
      });

      return {
        rows: normalized,
        cellStyles: normalized.map(r => r.map(() => ({})))
      };
    }
  }

  global.SmartTableEditor = SmartTableEditor;
})(window);
