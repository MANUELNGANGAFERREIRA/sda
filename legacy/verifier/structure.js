const EXPECTED_PRODUCER_PATTERN = /^iText\S* 7\.0\.5\b[\s\S]*modified using iText\S* 5\.5\.13\.3\b/i;

const EDITOR_PATTERN = new RegExp([
  'acrobat', 'adobe', 'smallpdf', 'canva', 'ilovepdf', 'sejda', 'pdfescape', 'pdf24', 'foxit',
  'nitro', 'pdf-lib', 'pdfkit', 'reportlab', 'fpdf', 'tcpdf', 'mupdf', 'skia', 'chrome',
  'chromium', 'microsoft.{0,3}word', 'libreoffice', 'openoffice', 'wkhtml', 'ghostscript',
  'quartz', 'pdfsam', 'pdfelement', 'wondershare', 'xodo', 'sodapdf', 'lightpdf', 'pdfcandy',
  'photoshop', 'illustrator', 'indesign', 'weasyprint', 'pdfmake', 'puppeteer', 'pandoc',
  'latex', 'dompdf', 'mpdf', 'jspdf', 'pdfbox', 'docfly', 'pdffiller', 'online2pdf',
  'pdf2go', 'cutepdf', 'primopdf', 'pdfgear', 'hancom', 'cairo', 'pdfforge', 'pdfcreator'
].join('|'), 'i');

function parsePdfInfoDate(value) {
  const match = /^D:(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(Z|[+\-]\d{2}'?\d{2}'?)?/.exec(String(value || ''));
  if (!match) {
    return null;
  }
  let zone = 'Z';
  if (match[7] && match[7] !== 'Z') {
    const digits = match[7].replace(/'/g, '');
    zone = digits.slice(0, 3) + ':' + digits.slice(3, 5);
  }
  const date = new Date(
    match[1] + '-' + match[2] + '-' + match[3] + 'T' + match[4] + ':' + match[5] + ':' + match[6] + zone
  );
  return Number.isNaN(date.getTime()) ? null : date;
}

function countOccurrences(text, pattern) {
  const found = text.match(pattern);
  return found ? found.length : 0;
}

function inspectPdfStructure(pdf, info) {
  const text = pdf.toString('latin1');
  const producer = info && info.Producer ? String(info.Producer) : '';
  const creator = info && info.Creator ? String(info.Creator) : '';
  const combined = producer + ' ' + creator;
  const created = parsePdfInfoDate(info && info.CreationDate);
  const modified = parsePdfInfoDate(info && info.ModDate);

  return {
    startsWithPdfHeader: text.startsWith('%PDF-'),
    eofMarkers: countOccurrences(text, /%%EOF/g),
    startxrefMarkers: countOccurrences(text, /startxref/g),
    signatureDictionaries: countOccurrences(text, /\/Type\s*\/Sig\b/g),
    hasAcroForm: /\/AcroForm\b/.test(text),
    isEncrypted: /\/Encrypt\b/.test(text),
    producer,
    creator,
    producerMatchesExpected: EXPECTED_PRODUCER_PATTERN.test(producer),
    editorDetected: EDITOR_PATTERN.test(combined) ? (combined.match(EDITOR_PATTERN) || [])[0] : null,
    createdAt: created ? created.toISOString() : null,
    modifiedAt: modified ? modified.toISOString() : null,
    createdEqualsModified: Boolean(created && modified && created.getTime() === modified.getTime()),
    pageCount: info && info.pageCount ? info.pageCount : null
  };
}

module.exports = { inspectPdfStructure };
