const forge = require('node-forge');

const asn1 = forge.asn1;

const OID_SIGNED_DATA = '1.2.840.113549.1.7.2';
const OID_MESSAGE_DIGEST = '1.2.840.113549.1.9.4';
const OID_SIGNING_TIME = '1.2.840.113549.1.9.5';

const DIGEST_OID_TO_NAME = {
  '1.3.14.3.2.26': 'sha1',
  '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384',
  '2.16.840.1.101.3.4.2.3': 'sha512'
};

function listByteRanges(pdfLatin1) {
  const pattern = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g;
  const found = [];
  let match = pattern.exec(pdfLatin1);
  while (match !== null) {
    found.push([Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])]);
    match = pattern.exec(pdfLatin1);
  }
  return found;
}

function readEnvelopeFromByteRange(pdf, byteRange) {
  const start = byteRange[0];
  const firstLength = byteRange[1];
  const secondStart = byteRange[2];
  const secondLength = byteRange[3];
  const coveredEnd = secondStart + secondLength;
  if (start !== 0 || firstLength <= 0 || secondStart <= firstLength || coveredEnd > pdf.length) {
    return { error: 'ByteRange inválido ou fora dos limites do ficheiro.' };
  }
  const gapText = pdf.subarray(firstLength, secondStart).toString('latin1').trim();
  if (gapText[0] !== '<' || gapText[gapText.length - 1] !== '>') {
    return { error: 'O ByteRange não isola corretamente o bloco /Contents da assinatura.' };
  }
  const hex = gapText.slice(1, -1).replace(/\s+/g, '');
  if (!hex.length || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return { error: 'Bloco /Contents da assinatura não é hexadecimal válido.' };
  }
  return { der: Buffer.from(hex, 'hex'), coveredEnd };
}

function buildSignedContentBinary(pdf, byteRange) {
  return Buffer.concat([
    pdf.subarray(byteRange[0], byteRange[0] + byteRange[1]),
    pdf.subarray(byteRange[2], byteRange[2] + byteRange[3])
  ]).toString('binary');
}

function stripLeadingZeroHex(hex) {
  return String(hex || '').toLowerCase().replace(/^0+/, '');
}

function readAuthenticatedAttributes(attributesNode) {
  const result = { messageDigest: null, signingTime: null };
  attributesNode.value.forEach((attribute) => {
    const oid = asn1.derToOid(attribute.value[0].value);
    const first = attribute.value[1].value[0];
    if (oid === OID_MESSAGE_DIGEST) {
      result.messageDigest = first.value;
    }
    if (oid === OID_SIGNING_TIME) {
      result.signingTime = first.type === asn1.Type.UTCTIME
        ? asn1.utcTimeToDate(first.value)
        : asn1.generalizedTimeToDate(first.value);
    }
  });
  return result;
}

function parsePkcs7SignedData(der) {
  const root = asn1.fromDer(forge.util.createBuffer(der.toString('binary')), {
    strict: false,
    parseAllBytes: false
  });
  const contentType = asn1.derToOid(root.value[0].value);
  if (contentType !== OID_SIGNED_DATA) {
    throw new Error('O bloco de assinatura não é PKCS#7 SignedData.');
  }
  const parts = root.value[1].value[0].value;
  const certificatesNode = parts.find(
    (node) => node.tagClass === asn1.Class.CONTEXT_SPECIFIC && node.type === 0
  );
  const signerInfosNode = parts[parts.length - 1];
  if (!signerInfosNode || !signerInfosNode.value || !signerInfosNode.value.length) {
    throw new Error('A assinatura não contém SignerInfo.');
  }

  const certificates = [];
  if (certificatesNode) {
    certificatesNode.value.forEach((node) => {
      try {
        certificates.push({
          certificate: forge.pki.certificateFromAsn1(node),
          der: asn1.toDer(node).getBytes()
        });
      } catch (error) {
        return;
      }
    });
  }

  const signerInfo = signerInfosNode.value[0].value;
  const sid = signerInfo[1];
  const digestOid = asn1.derToOid(signerInfo[2].value[0].value);
  let cursor = 3;
  let attributesNode = null;
  if (signerInfo[cursor].tagClass === asn1.Class.CONTEXT_SPECIFIC && signerInfo[cursor].type === 0) {
    attributesNode = signerInfo[cursor];
    cursor += 1;
  }
  cursor += 1;
  const signatureBytes = signerInfo[cursor].value;

  let serialHex = null;
  if (sid.tagClass === asn1.Class.UNIVERSAL && sid.value.length >= 2) {
    serialHex = stripLeadingZeroHex(forge.util.bytesToHex(sid.value[1].value));
  }

  return { certificates, digestOid, attributesNode, signatureBytes, serialHex };
}

function pickSignerCertificate(parsed) {
  if (!parsed.certificates.length) {
    return null;
  }
  if (parsed.serialHex) {
    const matched = parsed.certificates.find(
      (entry) => stripLeadingZeroHex(entry.certificate.serialNumber) === parsed.serialHex
    );
    if (matched) {
      return matched;
    }
  }
  return parsed.certificates[0];
}

function describeCertificate(entry, signingTime) {
  const certificate = entry.certificate;
  const readField = (holder, shortName) => {
    const field = holder.getField(shortName);
    return field ? String(field.value) : null;
  };
  const emailField = certificate.subject.getField({ name: 'emailAddress' });
  const sha256 = forge.md.sha256.create();
  sha256.update(entry.der);
  const fingerprint = sha256.digest().toHex().toUpperCase();
  const reference = signingTime || new Date();
  return {
    commonName: readField(certificate.subject, 'CN'),
    organization: readField(certificate.subject, 'O'),
    organizationalUnit: readField(certificate.subject, 'OU'),
    email: emailField ? String(emailField.value) : null,
    issuerCommonName: readField(certificate.issuer, 'CN'),
    issuerOrganization: readField(certificate.issuer, 'O'),
    serialNumber: certificate.serialNumber,
    fingerprintSha256: fingerprint,
    validFrom: certificate.validity.notBefore.toISOString(),
    validTo: certificate.validity.notAfter.toISOString(),
    validAtSigningTime:
      reference >= certificate.validity.notBefore && reference <= certificate.validity.notAfter
  };
}

function verifyCmsSignature(parsed, entry, signedContentBinary) {
  const hashName = DIGEST_OID_TO_NAME[parsed.digestOid];
  if (!hashName) {
    throw new Error('Algoritmo de hash da assinatura não suportado: ' + parsed.digestOid);
  }
  const contentDigest = forge.md[hashName].create();
  contentDigest.update(signedContentBinary);
  const contentDigestBytes = contentDigest.digest().getBytes();

  const publicKey = entry.certificate.publicKey;
  if (!publicKey || typeof publicKey.verify !== 'function') {
    throw new Error('A chave pública do certificado não é RSA.');
  }

  if (!parsed.attributesNode) {
    let directValid = false;
    try {
      directValid = publicKey.verify(contentDigestBytes, parsed.signatureBytes);
    } catch (error) {
      directValid = false;
    }
    return { hashName, digestMatches: true, signatureValid: directValid, signingTime: null };
  }

  const attributes = readAuthenticatedAttributes(parsed.attributesNode);
  const digestMatches = attributes.messageDigest === contentDigestBytes;

  const attributesAsSet = asn1.create(
    asn1.Class.UNIVERSAL,
    asn1.Type.SET,
    true,
    parsed.attributesNode.value
  );
  const attributesDigest = forge.md[hashName].create();
  attributesDigest.update(asn1.toDer(attributesAsSet).getBytes());

  let signatureValid = false;
  try {
    signatureValid = publicKey.verify(attributesDigest.digest().getBytes(), parsed.signatureBytes);
  } catch (error) {
    signatureValid = false;
  }
  return { hashName, digestMatches, signatureValid, signingTime: attributes.signingTime };
}

function readSignatureDictionaryDate(pdfLatin1) {
  const match = /\/Type\s*\/Sig\b[\s\S]{0,2000}?\/M\s*\(D:(\d{14})([+\-Z])?(\d{2})?'?(\d{2})?/.exec(pdfLatin1)
    || /\/M\s*\(D:(\d{14})([+\-Z])?(\d{2})?'?(\d{2})?[^)]*\)[\s\S]{0,2000}?\/Type\s*\/Sig\b/.exec(pdfLatin1);
  if (!match) {
    return null;
  }
  const stamp = match[1];
  const sign = match[2] === '-' ? '-' : '+';
  const offsetHours = match[3] || '00';
  const offsetMinutes = match[4] || '00';
  const iso = stamp.slice(0, 4) + '-' + stamp.slice(4, 6) + '-' + stamp.slice(6, 8) + 'T'
    + stamp.slice(8, 10) + ':' + stamp.slice(10, 12) + ':' + stamp.slice(12, 14)
    + (match[2] === 'Z' ? 'Z' : sign + offsetHours + ':' + offsetMinutes);
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatFingerprint(hex) {
  return hex.match(/.{2}/g).join(':');
}

function analyzeDigitalSignature(pdf, config) {
  const pdfLatin1 = pdf.toString('latin1');
  const byteRanges = listByteRanges(pdfLatin1);
  const report = {
    present: byteRanges.length > 0,
    signatureCount: byteRanges.length,
    byteRange: byteRanges[0] || null,
    coversWholeFile: false,
    trailingBytes: 0,
    parseError: null,
    digestAlgorithm: null,
    digestMatches: false,
    signatureValid: false,
    signingTime: null,
    signingTimeSource: null,
    signer: null,
    signerSubjectMatches: false,
    signerPinned: false,
    signerIssuerMatches: false
  };

  if (!report.present) {
    return report;
  }

  const byteRange = byteRanges[0];
  const envelope = readEnvelopeFromByteRange(pdf, byteRange);
  if (envelope.error) {
    report.parseError = envelope.error;
    return report;
  }

  const trailing = pdf.subarray(envelope.coveredEnd);
  report.trailingBytes = trailing.length;
  const onlyWhitespaceTrailing = trailing.every(
    (value) => value === 0x0a || value === 0x0d || value === 0x20 || value === 0x00
  );
  report.coversWholeFile = trailing.length === 0 || onlyWhitespaceTrailing;

  try {
    const parsed = parsePkcs7SignedData(envelope.der);
    const entry = pickSignerCertificate(parsed);
    if (!entry) {
      report.parseError = 'A assinatura não inclui o certificado do assinante.';
      return report;
    }
    const verification = verifyCmsSignature(parsed, entry, buildSignedContentBinary(pdf, byteRange));
    report.digestAlgorithm = verification.hashName.toUpperCase();
    report.digestMatches = verification.digestMatches;
    report.signatureValid = verification.signatureValid;

    let signingTime = verification.signingTime;
    let source = signingTime ? 'cms-signingTime' : null;
    if (!signingTime) {
      signingTime = readSignatureDictionaryDate(pdfLatin1);
      source = signingTime ? 'pdf-/M' : null;
    }
    report.signingTime = signingTime ? signingTime.toISOString() : null;
    report.signingTimeSource = source;

    const signer = describeCertificate(entry, signingTime);
    report.signer = Object.assign({}, signer, {
      fingerprintSha256: formatFingerprint(signer.fingerprintSha256),
      fingerprintRaw: signer.fingerprintSha256
    });
    const expectedEmail = config.signerEmail.toLowerCase();
    report.signerSubjectMatches =
      String(signer.commonName || '').toLowerCase() === expectedEmail
      || String(signer.email || '').toLowerCase() === expectedEmail;
    report.signerIssuerMatches =
      String(signer.issuerOrganization || '').toUpperCase().includes(config.signerOrganizationHint.toUpperCase());
    report.signerPinned = config.trustedSignerSha256.includes(signer.fingerprintSha256);
  } catch (error) {
    report.parseError = 'Falha ao interpretar a assinatura PKCS#7: ' + error.message;
  }

  return report;
}

module.exports = { analyzeDigitalSignature };
