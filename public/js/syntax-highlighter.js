/**
 * Syntax Highlighter Ultraligero para Puente
 * Diseñado especialmente para Python, Visual Basic (VBA/Macros), SQL, JS/TS y Bash
 * Cero dependencias externas. Resaltado limpio y rendimiento instantáneo.
 */
(function(global) {
  const LANGUAGES = {
    python: {
      name: 'Python',
      keywords: /\b(def|class|import|from|return|if|elif|else|while|for|in|try|except|finally|with|as|lambda|yield|async|await|pass|break|continue|None|True|False|is|not|and|or|self)\b/g,
      builtins: /\b(print|len|range|enumerate|zip|map|filter|int|str|float|list|dict|set|tuple|open|isinstance|type)\b/g,
      strings: /("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g,
      comments: /(#.*$)/gm,
      numbers: /\b(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g
    },
    vb: {
      name: 'Visual Basic',
      keywords: /\b(Sub|Function|End Sub|End Function|Dim|As|Set|Let|If|Then|Else|ElseIf|End If|For|To|Step|Next|While|Wend|Do|Loop|Until|Select|Case|End Select|With|End With|Call|Exit|Option|Explicit|Public|Private|Const|ByVal|ByRef|ReDim|Preserve|On Error|Resume|Goto|True|False|Nothing|Empty|Null)\b/gi,
      builtins: /\b(MsgBox|InputBox|Range|Cells|ActiveSheet|Worksheets|Workbook|Application|Sheets|CStr|CInt|CDbl|CLng|UBound|LBound|IsNumeric|IsEmpty|Format|Now|Date|Time)\b/gi,
      strings: /("(?:""|[^"\n\r])*")/g,
      comments: /(('|\bRem\b).*$)/gmi,
      numbers: /\b(\d+(?:\.\d+)?)\b/g
    },
    sql: {
      name: 'SQL',
      keywords: /\b(SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|FULL|ON|INSERT|INTO|VALUES|UPDATE|SET|DELETE|GROUP|BY|ORDER|HAVING|LIMIT|OFFSET|UNION|ALL|CREATE|TABLE|ALTER|DROP|INDEX|PRIMARY|KEY|FOREIGN|REFERENCES|NOT|NULL|DEFAULT|AS|AND|OR|IN|EXISTS|BETWEEN|LIKE|IS|CASE|WHEN|THEN|ELSE|END)\b/gi,
      builtins: /\b(COUNT|SUM|AVG|MIN|MAX|COALESCE|CONCAT|NOW|DATE|LOWER|UPPER|TRIM|SUBSTRING)\b/gi,
      strings: /('(?:''|[^'\n\r])*')/g,
      comments: /(--.*$|\/\*[\s\S]*?\*\/)/gm,
      numbers: /\b(\d+(?:\.\d+)?)\b/g
    },
    javascript: {
      name: 'JavaScript/TS',
      keywords: /\b(const|let|var|function|return|if|else|switch|case|break|default|for|while|do|in|of|try|catch|finally|throw|class|extends|new|this|super|import|export|from|as|async|await|typeof|instanceof|interface|type|enum)\b/g,
      builtins: /\b(console|document|window|Array|Object|String|Number|Boolean|Promise|JSON|Math|Date|fetch|setTimeout)\b/g,
      strings: /(`[\s\S]*?`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g,
      comments: /(\/\/.*$|\/\*[\s\S]*?\*\/)/gm,
      numbers: /\b(\d+(?:\.\d+)?)\b/g
    },
    bash: {
      name: 'Bash',
      keywords: /\b(if|then|else|elif|fi|for|in|do|done|while|until|case|esac|function|select|return|exit|export|source|alias)\b/g,
      builtins: /\b(echo|printf|cd|pwd|ls|cat|grep|sed|awk|curl|chmod|chown|mkdir|rm|cp|mv|sudo|apt|git|node|npm|python|tar|zip)\b/g,
      strings: /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g,
      comments: /(#.*$)/gm,
      numbers: /\b(\d+)\b/g
    }
  };

  function escapeHtml(text) {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function detectLanguage(code) {
    if (!code || code.length < 5) return 'text';

    // Detección Visual Basic / VBA
    if (/\b(Sub\s+\w+|Function\s+\w+|End\s+Sub|Dim\s+\w+\s+As|MsgBox\b|ActiveSheet|Worksheets)/i.test(code)) {
      return 'vb';
    }

    // Detección Python
    if (/\b(def\s+\w+\s*\(|class\s+\w+.*:|import\s+\w+|from\s+\w+\s+import|if\s+__name__\s*==\s*['"]__main__['"]|elif\b|print\s*\()/m.test(code)) {
      return 'python';
    }

    // Detección SQL
    if (/\b(SELECT\s+.*?\s+FROM|INSERT\s+INTO|CREATE\s+TABLE|ALTER\s+TABLE|UPDATE\s+.*?\s+SET)\b/i.test(code)) {
      return 'sql';
    }

    // Detección Bash
    if (/^#!\/bin\/(bash|sh)|(\b(sudo|curl|apt-get|git\s+(commit|push|pull|clone)|chmod\s+\+x)\b)/m.test(code)) {
      return 'bash';
    }

    // Detección JS/TS
    if (/\b(const\s+\w+\s*=|let\s+\w+\s*=|function\s+\w*\(|import\s+.*?from\s+['"]|export\s+(default|const)|console\.log)/.test(code)) {
      return 'javascript';
    }

    return 'text';
  }

  function highlight(code, lang) {
    if (!lang || lang === 'auto') {
      lang = detectLanguage(code);
    }

    if (lang === 'text' || !LANGUAGES[lang]) {
      return {
        html: escapeHtml(code),
        lang: 'text',
        label: 'Texto'
      };
    }

    const config = LANGUAGES[lang];
    const tokens = [];

    // Estrategia segura con marcadores de reemplazo
    let working = code;

    // 1. Strings
    working = working.replace(config.strings, (match) => {
      const idx = tokens.length;
      tokens.push({ type: 'string', content: match });
      return `___TK_STR_${idx}___`;
    });

    // 2. Comentarios
    working = working.replace(config.comments, (match) => {
      const idx = tokens.length;
      tokens.push({ type: 'comment', content: match });
      return `___TK_COM_${idx}___`;
    });

    // 3. Escape HTML base
    let html = escapeHtml(working);

    // 4. Keywords
    html = html.replace(config.keywords, (match) => {
      return `<span class="syn-kw">${match}</span>`;
    });

    // 5. Builtins
    if (config.builtins) {
      html = html.replace(config.builtins, (match) => {
        return `<span class="syn-built">${match}</span>`;
      });
    }

    // 6. Numbers
    if (config.numbers) {
      html = html.replace(config.numbers, (match) => {
        return `<span class="syn-num">${match}</span>`;
      });
    }

    // 7. Restaurar Strings y Comentarios escapados
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const safeContent = escapeHtml(tok.content);
      if (tok.type === 'string') {
        html = html.replace(`___TK_STR_${i}___`, `<span class="syn-str">${safeContent}</span>`);
      } else if (tok.type === 'comment') {
        html = html.replace(`___TK_COM_${i}___`, `<span class="syn-com">${safeContent}</span>`);
      }
    }

    return {
      html: html,
      lang: lang,
      label: config.name
    };
  }

  global.SyntaxHighlighter = {
    highlight,
    detectLanguage,
    LANGUAGES
  };
})(window);
