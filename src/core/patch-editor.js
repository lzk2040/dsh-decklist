import { parseCordisPatchContent } from './dsh-env.js';

export const MANAGED_START = '# >>> dsh-decklist managed start';
export const MANAGED_END = '# <<< dsh-decklist managed end';

const ENTRY_ID_LINE_RE = /^(\s*)-\s+id\s*:\s*(.+?)\s*$/;
const INSERT_HEADER_RE = /^-\s+insert\s*:\s*(?:#.*)?$/;
const DISABLED_LINE_RE = /^(\s*disabled\s*:\s*)([^#]*?)(\s*#.*)?$/;
const YAML_RESERVED_WORDS = new Set([
  'true', 'false', 'null', 'yes', 'no', 'on', 'off', 'y', 'n', '~',
]);
const SAFE_BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_BARE_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9@/_.-]*$/;
const SAFE_BARE_SCALAR_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;

function getLeadingSpaces(line) {
  let count = 0;
  while (count < line.length && line[count] === ' ') {
    count++;
  }
  return count;
}

function parseYamlScalar(rawValue) {
  if (typeof rawValue !== 'string') return '';
  const trimmed = rawValue.trimStart();
  if (trimmed.length === 0) return '';

  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    let out = '';
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (quote === '"' && ch === '\\' && i + 1 < trimmed.length) {
        out += trimmed[i + 1];
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && trimmed[i + 1] === "'") {
        out += "'";
        i++;
        continue;
      }
      if (ch === quote) {
        return out;
      }
      out += ch;
    }
    return out;
  }

  if (trimmed.startsWith('#')) {
    return '';
  }
  return trimmed.replace(/\s+#.*$/, '').trim();
}

function formatYamlKey(key) {
  if (SAFE_BARE_KEY_RE.test(key) && !YAML_RESERVED_WORDS.has(key.toLowerCase())) {
    return key;
  }
  return JSON.stringify(key);
}

function formatYamlId(cordisId) {
  if (SAFE_BARE_ID_RE.test(cordisId) && !YAML_RESERVED_WORDS.has(cordisId.toLowerCase())) {
    return cordisId;
  }
  return JSON.stringify(cordisId);
}

function formatYamlScalar(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    if (SAFE_BARE_SCALAR_RE.test(value) && !YAML_RESERVED_WORDS.has(value.toLowerCase())) {
      return value;
    }
    return JSON.stringify(value);
  }
  return JSON.stringify(String(value));
}

function extractFlatScalarConfig(seedConfig) {
  if (!seedConfig || typeof seedConfig !== 'object' || Array.isArray(seedConfig)) {
    return [];
  }
  const out = [];
  for (const [key, value] of Object.entries(seedConfig)) {
    if (typeof key !== 'string' || key.length === 0) continue;
    if (/[\r\n\0]/.test(key)) continue;
    if (
      value === null ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value)) ||
      typeof value === 'string'
    ) {
      out.push([key, value]);
    }
  }
  return out;
}

function hasNonEmptySeedConfig(seedConfig) {
  return Boolean(
    seedConfig &&
    typeof seedConfig === 'object' &&
    !Array.isArray(seedConfig) &&
    Object.keys(seedConfig).length > 0
  );
}

function isManagedStart(trimmed) {
  return trimmed === MANAGED_START || trimmed.startsWith(MANAGED_START);
}

function isManagedEnd(trimmed) {
  return trimmed === MANAGED_END || trimmed.startsWith(MANAGED_END);
}

function findBlockEndLine(lines, startLineNo, baseIndent) {
  let endLineNo = startLineNo;
  for (let j = startLineNo + 1; j < lines.length; j++) {
    const subLine = lines[j];
    const subTrimmed = subLine.trim();
    if (subTrimmed === '') continue;
    if (subTrimmed.startsWith('#')) {
      if (isManagedStart(subTrimmed) || isManagedEnd(subTrimmed)) {
        break;
      }
      continue;
    }
    const subIndent = getLeadingSpaces(subLine);
    if (subIndent <= baseIndent) {
      break;
    }
    endLineNo = j;
  }
  return endLineNo;
}

function findManagedBlock(lines) {
  let startLineNo = -1;
  let endLineNo = -1;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (isManagedStart(trimmed)) {
      if (startLineNo !== -1 && endLineNo === -1) {
        throw new Error(`Refusing to edit cordis.patch.yml: nested or unclosed managed start marker at line ${i + 1}.`);
      }
      if (endLineNo !== -1) {
        throw new Error(`Refusing to edit cordis.patch.yml: multiple managed blocks found (second starts at line ${i + 1}).`);
      }
      startLineNo = i;
    } else if (isManagedEnd(trimmed)) {
      if (startLineNo === -1 || endLineNo !== -1) {
        throw new Error(`Refusing to edit cordis.patch.yml: unmatched managed end marker at line ${i + 1}.`);
      }
      endLineNo = i;
    }
  }

  if (startLineNo !== -1 && endLineNo === -1) {
    throw new Error(`Refusing to edit cordis.patch.yml: unclosed managed start marker at line ${startLineNo + 1}.`);
  }

  if (startLineNo === -1) {
    return null;
  }

  return {
    startLineNo,
    endLineNo,
    indent: getLeadingSpaces(lines[startLineNo]),
  };
}

function parsePatchDocument(lines) {
  const managed = findManagedBlock(lines);
  const entries = [];

  let insertBlockIndent = null;
  let insertEntryIndent = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const indent = getLeadingSpaces(line);
    if (insertBlockIndent !== null && indent <= insertBlockIndent) {
      insertBlockIndent = null;
      insertEntryIndent = null;
    }

    if (INSERT_HEADER_RE.test(trimmed)) {
      insertBlockIndent = indent;
      insertEntryIndent = null;
      continue;
    }

    const isSeqItem = /^-\s+/.test(trimmed);
    const isInsertEntryLevel =
      insertBlockIndent !== null &&
      indent > insertBlockIndent &&
      (insertEntryIndent === null || indent === insertEntryIndent) &&
      isSeqItem;
    const isTopEntryLevel = insertBlockIndent === null && indent === 0 && isSeqItem;

    if (!isInsertEntryLevel && !isTopEntryLevel) {
      // Skip indented children of non-insert top-level mappings so nested "- id:" lines are ignored.
      if (insertBlockIndent === null && indent === 0) {
        i = findBlockEndLine(lines, i, indent);
      }
      continue;
    }

    if (isInsertEntryLevel && insertEntryIndent === null) {
      insertEntryIndent = indent;
    }

    const endLineNo = findBlockEndLine(lines, i, indent);
    const idMatch = ENTRY_ID_LINE_RE.exec(line);
    if (!idMatch) {
      // Non-id sibling item (e.g. "- remove:" or "- name: ..."): skip its entire body to avoid nested "- id:".
      i = endLineNo;
      continue;
    }

    const id = parseYamlScalar(idMatch[2]);
    if (!id) {
      i = endLineNo;
      continue;
    }

    let disabled = null;
    let disabledLineNo = -1;
    let propIndent = null;
    let inNestedBlock = false;

    for (let j = i + 1; j <= endLineNo; j++) {
      const subLine = lines[j];
      const subTrimmed = subLine.trim();
      if (subTrimmed === '' || subTrimmed.startsWith('#')) continue;

      const subIndent = getLeadingSpaces(subLine);
      if (propIndent === null) {
        propIndent = subIndent;
      }

      if (inNestedBlock) {
        if (subIndent > propIndent || (subIndent === propIndent && subTrimmed.startsWith('-'))) {
          continue;
        }
        inNestedBlock = false;
      }

      if (subIndent !== propIndent) continue;

      const disabledMatch = /^disabled\s*:\s*(.*)$/.exec(subTrimmed);
      if (disabledMatch) {
        disabledLineNo = j;
        const val = parseYamlScalar(disabledMatch[1]).toLowerCase();
        if (val === 'true') disabled = true;
        else if (val === 'false') disabled = false;
        continue;
      }

      const keyMatch = /^[A-Za-z0-9_.-]+\s*:\s*(.*)$/.exec(subTrimmed);
      if (keyMatch) {
        const afterColon = keyMatch[1].trim();
        if (
          afterColon === '' ||
          afterColon.startsWith('#') ||
          /^[|>][0-9+-]*\s*(?:#.*)?$/.test(afterColon)
        ) {
          inNestedBlock = true;
        }
      }
    }

    const inManagedBlock = managed !== null && i > managed.startLineNo && i < managed.endLineNo;
    entries.push({
      id,
      lineNo: i,
      endLineNo,
      indent,
      propIndent: propIndent ?? indent + 2,
      disabled,
      disabledLineNo,
      inManagedBlock,
    });

    i = endLineNo;
  }

  return { managed, entries };
}

function buildManagedEntryLines(cordisId, entryIndent, disabled, scalarEntries) {
  const pad = ' '.repeat(entryIndent);
  const propPad = ' '.repeat(entryIndent + 2);
  const configPad = ' '.repeat(entryIndent + 4);
  const out = [`${pad}- id: ${formatYamlId(cordisId)}`];

  if (typeof disabled === 'boolean') {
    out.push(`${propPad}disabled: ${disabled}`);
  }

  if (scalarEntries.length > 0) {
    out.push(`${propPad}config:`);
    for (const [key, value] of scalarEntries) {
      out.push(`${configPad}${formatYamlKey(key)}: ${formatYamlScalar(value)}`);
    }
  }

  return out;
}

function appendToManagedBlock(lines, doc, cordisId, disabled, scalarEntries) {
  if (doc.managed === null) {
    const entryLines = buildManagedEntryLines(cordisId, 2, disabled, scalarEntries);
    if (lines.length === 0) {
      lines.push(MANAGED_START, '- insert:', ...entryLines, MANAGED_END, '');
      return;
    }
    const hadTrailingEmpty = lines[lines.length - 1] === '';
    if (hadTrailingEmpty) {
      lines.pop();
    }
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') {
      lines.push('');
    }
    lines.push(MANAGED_START, '- insert:', ...entryLines, MANAGED_END, '');
    return;
  }

  const { startLineNo, endLineNo, indent: markerIndent } = doc.managed;
  const managedEntries = doc.entries.filter((entry) => entry.inManagedBlock);

  let hasInsertInside = false;
  let insertLineIndent = markerIndent;
  for (let i = startLineNo + 1; i < endLineNo; i++) {
    const trimmed = lines[i].trim();
    if (INSERT_HEADER_RE.test(trimmed)) {
      hasInsertInside = true;
      insertLineIndent = getLeadingSpaces(lines[i]);
      break;
    }
  }

  if (managedEntries.length > 0) {
    const entryIndent = managedEntries[managedEntries.length - 1].indent;
    const entryLines = buildManagedEntryLines(cordisId, entryIndent, disabled, scalarEntries);
    lines.splice(endLineNo, 0, ...entryLines);
    return;
  }

  if (hasInsertInside) {
    const entryIndent = insertLineIndent + 2;
    const entryLines = buildManagedEntryLines(cordisId, entryIndent, disabled, scalarEntries);
    lines.splice(endLineNo, 0, ...entryLines);
    return;
  }

  if (markerIndent > 0) {
    const entryLines = buildManagedEntryLines(cordisId, markerIndent, disabled, scalarEntries);
    lines.splice(endLineNo, 0, ...entryLines);
    return;
  }

  const entryLines = buildManagedEntryLines(cordisId, 2, disabled, scalarEntries);
  lines.splice(endLineNo, 0, '- insert:', ...entryLines);
}

function cleanupEmptyManagedBlock(lines) {
  const managed = findManagedBlock(lines);
  if (!managed) return;

  for (let i = managed.startLineNo + 1; i < managed.endLineNo; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === '' || trimmed.startsWith('#') || INSERT_HEADER_RE.test(trimmed)) {
      continue;
    }
    return;
  }

  let deleteStart = managed.startLineNo;
  const deleteEnd = managed.endLineNo;
  if (
    managed.indent === 0 &&
    deleteStart > 0 &&
    lines[deleteStart - 1].trim() === '' &&
    (deleteStart === 1 || lines[deleteStart - 2].trim() !== '')
  ) {
    deleteStart -= 1;
  }

  lines.splice(deleteStart, deleteEnd - deleteStart + 1);
}

function addUnique(list, seen, value) {
  if (!seen.has(value)) {
    seen.add(value);
    list.push(value);
  }
}

/**
 * Apply minimal, comment-preserving mutations to `cordis.patch.yml` content.
 * Preserves UTF-8 BOM, CRLF vs LF line endings, comments, and existing `config:` blocks.
 * @param {string} rawContent
 * @param {Array<{ cordisId: string, disabled?: boolean, seedConfig?: Record<string, any> | null, removeSeeded?: boolean }>} mutations
 */
export function applyPatchMutations(rawContent, mutations) {
  const input = typeof rawContent === 'string' ? rawContent : '';
  const hasBom = input.charCodeAt(0) === 0xfeff;
  const eol = input.includes('\r\n') ? '\r\n' : '\n';

  // Reuse dsh-env's broken-comment detection rule to refuse blind writes on malformed YAML comments.
  const precheck = parseCordisPatchContent(input);
  if (precheck.brokenCommentLines.length > 0) {
    const lineNos = precheck.brokenCommentLines.map((item) => item.lineNo + 1);
    throw new Error(
      `Refusing to edit cordis.patch.yml: detected broken comment line(s) containing "- id:" at line(s) ${lineNos.join(', ')}. Fix those comment lines before editing.`
    );
  }

  const withoutBom = hasBom ? input.slice(1) : input;
  const normalized = withoutBom.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized === '' ? [] : normalized.split('\n');

  const updatedInPlace = [];
  const managedWritten = [];
  const seededConfigs = [];
  const skippedExistingConfig = [];

  const updatedSeen = new Set();
  const managedSeen = new Set();
  const seededSeen = new Set();
  const skippedSeen = new Set();

  const items = Array.isArray(mutations) ? mutations : [];
  let mutated = false;

  for (const mutation of items) {
    if (!mutation || typeof mutation !== 'object') continue;
    const cordisId = typeof mutation.cordisId === 'string' ? mutation.cordisId.trim() : '';
    if (!cordisId || /[\r\n\0]/.test(cordisId)) {
      throw new Error(`Invalid cordisId mutation target: ${JSON.stringify(mutation.cordisId)}`);
    }

    const doc = parsePatchDocument(lines);
    const matching = doc.entries.filter((entry) => entry.id === cordisId);

    if (matching.length > 0) {
      if (mutation.removeSeeded === true) {
        const managedMatches = matching
          .filter((entry) => entry.inManagedBlock)
          .sort((a, b) => b.lineNo - a.lineNo);
        if (managedMatches.length > 0) {
          for (const entry of managedMatches) {
            lines.splice(entry.lineNo, entry.endLineNo - entry.lineNo + 1);
          }
          cleanupEmptyManagedBlock(lines);
          mutated = true;
        }
        continue;
      }

      if (hasNonEmptySeedConfig(mutation.seedConfig)) {
        addUnique(skippedExistingConfig, skippedSeen, cordisId);
      }

      if (typeof mutation.disabled === 'boolean') {
        const targetBool = mutation.disabled;
        let entryUpdated = false;
        // Apply bottom-up so inserted lines never shift earlier indices.
        const sortedMatches = [...matching].sort((a, b) => b.lineNo - a.lineNo);
        for (const entry of sortedMatches) {
          if (entry.disabledLineNo !== -1) {
            if (entry.disabled !== targetBool) {
              const oldLine = lines[entry.disabledLineNo];
              const m = DISABLED_LINE_RE.exec(oldLine);
              if (m) {
                lines[entry.disabledLineNo] = `${m[1]}${targetBool}${m[3] || ''}`;
              } else {
                lines[entry.disabledLineNo] = `${' '.repeat(entry.propIndent)}disabled: ${targetBool}`;
              }
              entryUpdated = true;
            }
          } else {
            lines.splice(entry.lineNo + 1, 0, `${' '.repeat(entry.propIndent)}disabled: ${targetBool}`);
            entryUpdated = true;
          }
        }
        if (entryUpdated) {
          mutated = true;
          addUnique(updatedInPlace, updatedSeen, cordisId);
        }
      }
      continue;
    }

    if (mutation.removeSeeded === true) {
      continue;
    }

    const disabled = typeof mutation.disabled === 'boolean' ? mutation.disabled : undefined;
    const scalarEntries = extractFlatScalarConfig(mutation.seedConfig);
    if (disabled === undefined && scalarEntries.length === 0) {
      continue;
    }
    appendToManagedBlock(lines, doc, cordisId, disabled, scalarEntries);
    mutated = true;
    addUnique(managedWritten, managedSeen, cordisId);
    if (scalarEntries.length > 0) {
      addUnique(seededConfigs, seededSeen, cordisId);
    }
  }

  if (!mutated) {
    return {
      content: input,
      changed: false,
      updatedInPlace,
      managedWritten,
      seededConfigs,
      skippedExistingConfig,
    };
  }

  const body = lines.join(eol);
  const content = hasBom ? '\uFEFF' + body : body;
  return {
    content,
    changed: content !== input,
    updatedInPlace,
    managedWritten,
    seededConfigs,
    skippedExistingConfig,
  };
}
