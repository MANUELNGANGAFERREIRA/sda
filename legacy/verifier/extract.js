const pdfParse = require('pdf-parse/lib/pdf-parse.js');

const FIELD_LABELS = [
  { key: 'telemovelDestinatario', pattern: /^N[º°o]?\s*de\s*Telem[óo]vel\s*Destinat[áa]rio/i },
  { key: 'dataHora', pattern: /^Data\s*-\s*Hora/i },
  { key: 'operacao', pattern: /^Opera[çc][ãa]o/i },
  { key: 'destinatario', pattern: /^Destinat[áa]rio/i },
  { key: 'iban', pattern: /^IBAN(?!\s*:)/i },
  { key: 'montante', pattern: /^Montante/i },
  { key: 'comissao', pattern: /^Comiss[ãa]o/i },
  { key: 'imposto', pattern: /^Imposto/i },
  { key: 'total', pattern: /^Total/i },
  { key: 'transacao', pattern: /^Transac[çc][ãa]o/i },
  { key: 'mensagem', pattern: /^Mensagem/i }
];

const FOOTER_ACCOUNT_PATTERN = /^(Conta|IBAN)\s*:\s*(\d{21})\s*\|\s*(\d{6})\*+(\d{4})\s*$/;

async function readPdfText(pdf) {
  const result = await pdfParse(pdf);
  return { text: result.text || '', info: Object.assign({}, result.info || {}, { pageCount: result.numpages }) };
}

function matchLabelAtLineStart(line) {
  for (let index = 0; index < FIELD_LABELS.length; index += 1) {
    const match = FIELD_LABELS[index].pattern.exec(line);
    if (match) {
      return { key: FIELD_LABELS[index].key, rest: line.slice(match[0].length).trim() };
    }
  }
  return null;
}

function collectLabelledFields(lines) {
  const fields = {};
  for (let index = 0; index < lines.length; index += 1) {
    const hit = matchLabelAtLineStart(lines[index]);
    if (hit && !(hit.key in fields)) {
      let value = hit.rest;
      if (!value && index + 1 < lines.length && !matchLabelAtLineStart(lines[index + 1])) {
        value = lines[index + 1];
      }
      fields[hit.key] = value;
    }
  }
  return fields;
}

function collectFooterAccount(lines) {
  for (let index = 0; index < lines.length; index += 1) {
    const match = FOOTER_ACCOUNT_PATTERN.exec(lines[index]);
    if (match) {
      return {
        label: match[1],
        nib: match[2],
        bankCode: match[2].slice(0, 4),
        cardBin: match[3],
        cardLast4: match[4]
      };
    }
  }
  return null;
}

function detectBankFromText(text, hints) {
  for (let index = 0; index < hints.length; index += 1) {
    if (hints[index].pattern.test(text)) {
      return { code: hints[index].code, name: hints[index].name };
    }
  }
  return null;
}

function parseKwanzaAmount(value) {
  const match = /^(\d{1,3}(?:\.\d{3})*|\d+),(\d{2})\s*Kz$/i.exec(String(value || '').trim());
  if (!match) {
    return null;
  }
  return Number(match[1].replace(/\./g, '') + '.' + match[2]);
}

function parseOptionalKwanzaAmount(value) {
  const trimmed = String(value === undefined ? '' : value).trim();
  if (trimmed === '-' || trimmed === '') {
    return 0;
  }
  return parseKwanzaAmount(trimmed);
}

function parseOperationDateTime(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(String(value || '').trim());
  if (!match) {
    return null;
  }
  const numbers = match.slice(1, 7).map(Number);
  const date = new Date(
    match[1] + '-' + match[2] + '-' + match[3] + 'T' + match[4] + ':' + match[5] + ':' + match[6] + '+01:00'
  );
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const check = new Date(date.getTime() + 3600 * 1000);
  const matches =
    check.getUTCFullYear() === numbers[0]
    && check.getUTCMonth() + 1 === numbers[1]
    && check.getUTCDate() === numbers[2]
    && check.getUTCHours() === numbers[3]
    && check.getUTCMinutes() === numbers[4]
    && check.getUTCSeconds() === numbers[5];
  return matches ? date : null;
}

function normalizeSpaces(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function extractReceiptFields(text, config) {
  const lines = text
    .normalize('NFC')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const raw = collectLabelledFields(lines);
  const account = collectFooterAccount(lines);
  const bankFromText = detectBankFromText(text, config.bankTextHints);

  const operationDate = parseOperationDateTime(raw.dataHora);
  const phoneDigits = raw.telemovelDestinatario ? raw.telemovelDestinatario.replace(/\D/g, '') : '';
  const ibanCompact = raw.iban ? raw.iban.replace(/[.\s]/g, '').toUpperCase() : '';

  return {
    raw,
    account,
    bankFromText,
    parsed: {
      operationDate,
      operation: normalizeSpaces(raw.operacao),
      recipientName: normalizeSpaces(raw.destinatario),
      recipientIban: ibanCompact,
      recipientPhone: phoneDigits,
      amount: parseKwanzaAmount(raw.montante),
      commission: parseOptionalKwanzaAmount(raw.comissao),
      tax: parseOptionalKwanzaAmount(raw.imposto),
      total: parseKwanzaAmount(raw.total),
      transactionNumber: normalizeSpaces(raw.transacao),
      message: raw.mensagem && raw.mensagem !== '-' ? normalizeSpaces(raw.mensagem) : ''
    }
  };
}

module.exports = { readPdfText, extractReceiptFields };
