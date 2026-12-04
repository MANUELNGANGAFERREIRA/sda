const { loadVerifierConfig } = require('./config');
const { analyzeDigitalSignature } = require('./signature');
const { inspectPdfStructure } = require('./structure');
const { readPdfText, extractReceiptFields } = require('./extract');
const { evaluateReplay, buildTransactionFingerprint, sha256Hex } = require('./replay');
const {
  validateAngolanIban,
  formatIbanForDisplay,
  isValidAngolanMobile,
  formatMobileForDisplay,
  isValidTransactionNumber,
  isMaskedCardShapeValid,
  formatKwanza,
  amountsAreEqual
} = require('./validators');

function createCheckCollector() {
  const checks = [];
  return {
    checks,
    add(id, group, label, status, detail, options) {
      const settings = options || {};
      checks.push({
        id,
        group,
        label,
        status,
        detail,
        risk: status === 'pass' ? 0 : settings.risk || 0,
        critical: status === 'fail' && Boolean(settings.critical)
      });
    }
  };
}

function checkSignatureLayer(collector, signature, config) {
  const group = 'Assinatura digital';

  if (!signature.present) {
    collector.add('SIG_PRESENT', group, 'Assinatura digital presente', 'fail',
      'O PDF não contém assinatura digital. Os comprovativos originais do MULTICAIXA Express vêm assinados pela EMIS.',
      { risk: 100, critical: true });
    return;
  }
  collector.add('SIG_PRESENT', group, 'Assinatura digital presente', 'pass',
    signature.signatureCount + ' assinatura(s) encontrada(s).');

  if (signature.signatureCount > 1) {
    collector.add('SIG_COUNT', group, 'Uma única assinatura', 'warn',
      'Foram encontradas ' + signature.signatureCount + ' assinaturas; o original tem apenas uma.', { risk: 25 });
  }

  if (signature.parseError) {
    collector.add('SIG_PARSE', group, 'Bloco de assinatura legível', 'fail', signature.parseError,
      { risk: 100, critical: true });
    return;
  }

  collector.add('SIG_COVERAGE', group, 'Assinatura cobre o ficheiro inteiro',
    signature.coversWholeFile ? 'pass' : 'fail',
    signature.coversWholeFile
      ? 'Nenhum byte foi acrescentado depois da assinatura.'
      : 'Existem ' + signature.trailingBytes + ' bytes depois da zona assinada (atualização incremental / edição posterior).',
    { risk: 90, critical: true });

  collector.add('SIG_DIGEST', group, 'Integridade do conteúdo (hash)',
    signature.digestMatches ? 'pass' : 'fail',
    signature.digestMatches
      ? 'O hash ' + signature.digestAlgorithm + ' do conteúdo coincide com o hash assinado.'
      : 'O conteúdo do PDF foi alterado depois de assinado: o hash não coincide.',
    { risk: 100, critical: true });

  collector.add('SIG_CRYPTO', group, 'Assinatura criptográfica válida (RSA)',
    signature.signatureValid ? 'pass' : 'fail',
    signature.signatureValid
      ? 'A assinatura verifica com a chave pública do certificado incluído.'
      : 'A assinatura RSA não verifica com o certificado incluído.',
    { risk: 100, critical: true });

  const signer = signature.signer;
  if (!signer) {
    return;
  }

  collector.add('SIG_SIGNER', group, 'Assinante é o MULTICAIXA Express (EMIS)',
    signature.signerSubjectMatches ? 'pass' : 'fail',
    signature.signerSubjectMatches
      ? 'Certificado emitido para ' + config.signerEmail + '.'
      : 'O certificado pertence a "' + (signer.commonName || 'desconhecido') + '", não a ' + config.signerEmail + '.',
    { risk: 90, critical: true });

  collector.add('SIG_ISSUER', group, 'Emissor do certificado reconhecido',
    signature.signerIssuerMatches ? 'pass' : 'warn',
    signature.signerIssuerMatches
      ? 'Emitido por ' + (signer.issuerCommonName || signer.issuerOrganization) + '.'
      : 'Emissor inesperado: ' + (signer.issuerOrganization || signer.issuerCommonName || 'desconhecido') + '.',
    { risk: 35 });

  collector.add('SIG_PIN', group, 'Certificado coincide com o certificado de referência',
    signature.signerPinned ? 'pass' : 'warn',
    signature.signerPinned
      ? 'Impressão digital SHA-256 conhecida (' + signer.fingerprintSha256.slice(0, 23) + '…).'
      : 'Impressão digital desconhecida (' + signer.fingerprintSha256 + '). Pode ser um certificado renovado ou forjado com o mesmo nome.',
    { risk: 45 });

  collector.add('SIG_CERT_VALIDITY', group, 'Certificado válido na data da assinatura',
    signer.validAtSigningTime ? 'pass' : 'fail',
    signer.validAtSigningTime
      ? 'Válido de ' + signer.validFrom.slice(0, 10) + ' até ' + signer.validTo.slice(0, 10) + '.'
      : 'A data de assinatura está fora do período de validade do certificado.',
    { risk: 60 });
}

function checkMetadataLayer(collector, structure, signature) {
  const group = 'Metadados e estrutura';

  collector.add('META_HEADER', group, 'Cabeçalho PDF válido',
    structure.startsWithPdfHeader ? 'pass' : 'fail',
    structure.startsWithPdfHeader ? 'Ficheiro começa por %PDF-.' : 'O ficheiro não começa por %PDF-.',
    { risk: 100, critical: true });

  if (structure.editorDetected) {
    collector.add('META_EDITOR', group, 'Sem sinais de editor de PDF', 'fail',
      'Metadados indicam software de edição/geração: "' + structure.editorDetected + '" (' + (structure.producer || structure.creator) + ').',
      { risk: 100, critical: true });
  } else if (structure.producerMatchesExpected) {
    collector.add('META_EDITOR', group, 'Sem sinais de editor de PDF', 'pass',
      'Producer coincide com o gerador oficial (iText 7.0.5 assinado via iText 5.5.13.3).');
  } else {
    collector.add('META_EDITOR', group, 'Sem sinais de editor de PDF', 'warn',
      'Producer diferente do habitual: "' + (structure.producer || 'vazio') + '".', { risk: 30 });
  }

  const singleRevision = structure.eofMarkers === 1 && structure.startxrefMarkers === 1;
  collector.add('STRUCT_REVISIONS', group, 'Sem atualizações incrementais',
    singleRevision ? 'pass' : 'fail',
    singleRevision
      ? 'Uma só revisão do documento (1 marcador %%EOF).'
      : 'Marcadores %%EOF: ' + structure.eofMarkers + ', startxref: ' + structure.startxrefMarkers + '. O original tem exatamente 1 de cada; mais indica edição posterior.',
    { risk: 80, critical: true });

  const oneSignatureDictionary = structure.signatureDictionaries === 1;
  collector.add('STRUCT_SIGDICT', group, 'Dicionário de assinatura único',
    oneSignatureDictionary ? 'pass' : 'warn',
    oneSignatureDictionary
      ? 'Um campo de assinatura, como no original.'
      : 'Encontrados ' + structure.signatureDictionaries + ' dicionários de assinatura.',
    { risk: 25 });

  collector.add('STRUCT_PAGES', group, 'Documento de uma página',
    structure.pageCount === 1 ? 'pass' : 'warn',
    structure.pageCount === 1 ? 'Uma página, como no original.' : 'Número de páginas inesperado: ' + structure.pageCount + '.',
    { risk: 20 });

  collector.add('META_DATES', group, 'Datas de criação e modificação coerentes',
    structure.createdEqualsModified ? 'pass' : 'warn',
    structure.createdEqualsModified
      ? 'CreationDate = ModDate (' + structure.createdAt + ').'
      : 'CreationDate e ModDate diferem ou estão ausentes (criado: ' + structure.createdAt + ', modificado: ' + structure.modifiedAt + ').',
    { risk: 35 });

  if (structure.createdAt && signature.signingTime) {
    const delta = Math.abs(new Date(structure.createdAt).getTime() - new Date(signature.signingTime).getTime()) / 1000;
    collector.add('META_SIGNING_TIME', group, 'Data de criação coincide com a assinatura',
      delta <= 120 ? 'pass' : 'warn',
      delta <= 120
        ? 'Diferença de ' + Math.round(delta) + ' s entre criação e assinatura.'
        : 'O PDF foi criado ' + Math.round(delta) + ' s longe do momento da assinatura.',
      { risk: 30 });
  }
}

function checkFieldExtractionLayer(collector, extraction, config) {
  const group = 'Extração de campos';
  const parsed = extraction.parsed;
  const operation = parsed.operation;
  const isExpress = /express/i.test(operation);
  const isBank = /banc[áa]ria/i.test(operation);

  const required = ['dataHora', 'operacao', 'montante', 'total', 'transacao'];
  if (isExpress) {
    required.push('telemovelDestinatario');
  } else if (isBank) {
    required.push('destinatario', 'iban');
  }
  const missing = required.filter((key) => !extraction.raw[key]);

  collector.add('TEXT_FIELDS', group, 'Campos obrigatórios presentes',
    missing.length === 0 ? 'pass' : 'fail',
    missing.length === 0
      ? 'Todos os campos esperados para "' + operation + '" foram encontrados.'
      : 'Campos em falta: ' + missing.join(', ') + '.',
    { risk: 70, critical: missing.length >= 3 });

  const knownOperation = config.knownOperations.some((name) => name.toLowerCase() === operation.toLowerCase());
  collector.add('TEXT_OPERATION', group, 'Tipo de operação reconhecido',
    knownOperation ? 'pass' : 'warn',
    knownOperation ? operation + '.' : 'Operação não reconhecida: "' + operation + '".',
    { risk: 25 });

  collector.add('TEXT_PANEL', group, 'Cabeçalho do comprovativo MULTICAIXA Express',
    extraction.bankFromText || extraction.account ? 'pass' : 'warn',
    extraction.bankFromText || extraction.account
      ? 'Rodapé e identificação do banco encontrados.'
      : 'Não foi possível identificar banco nem conta do ordenante.',
    { risk: 25 });
}

function checkMathLayer(collector, extraction) {
  const group = 'Validação matemática';
  const parsed = extraction.parsed;

  const allNumbersPresent = [parsed.amount, parsed.commission, parsed.tax, parsed.total]
    .every((value) => typeof value === 'number' && !Number.isNaN(value));
  if (!allNumbersPresent) {
    collector.add('MATH_TOTAL', group, 'Montante + comissão + imposto = total', 'fail',
      'Não foi possível interpretar os valores monetários.', { risk: 70, critical: true });
    return;
  }

  const expected = parsed.amount + parsed.commission + parsed.tax;
  const balanced = amountsAreEqual(expected, parsed.total);
  collector.add('MATH_TOTAL', group, 'Montante + comissão + imposto = total',
    balanced ? 'pass' : 'fail',
    balanced
      ? formatKwanza(parsed.amount) + ' + ' + formatKwanza(parsed.commission) + ' + ' + formatKwanza(parsed.tax) + ' = ' + formatKwanza(parsed.total) + '.'
      : 'Soma esperada ' + formatKwanza(expected) + ' mas o total indicado é ' + formatKwanza(parsed.total) + '.',
    { risk: 100, critical: true });

  collector.add('MATH_POSITIVE', group, 'Montante positivo',
    parsed.amount > 0 ? 'pass' : 'fail',
    parsed.amount > 0 ? 'Montante superior a zero.' : 'Montante nulo ou negativo.',
    { risk: 70, critical: true });
}

function checkFormatLayer(collector, extraction, config) {
  const group = 'Regras de formato';
  const parsed = extraction.parsed;
  const isExpress = /express/i.test(parsed.operation);
  const isBank = /banc[áa]ria/i.test(parsed.operation);

  if (isExpress || parsed.recipientPhone) {
    const phoneOk = isValidAngolanMobile(parsed.recipientPhone);
    collector.add('FMT_PHONE', group, 'Telemóvel do destinatário (9 dígitos, começa por 9)',
      phoneOk ? 'pass' : 'fail',
      phoneOk ? formatMobileForDisplay(parsed.recipientPhone) + '.' : 'Valor inválido: "' + (extraction.raw.telemovelDestinatario || '') + '".',
      { risk: 40 });
  }

  if (isBank || parsed.recipientIban) {
    const iban = validateAngolanIban(parsed.recipientIban);
    collector.add('FMT_IBAN_FORMAT', group, 'IBAN angolano (AO + 23 dígitos)',
      iban.formatOk ? 'pass' : 'fail',
      iban.formatOk ? formatIbanForDisplay(parsed.recipientIban) + '.' : 'Formato inválido: "' + (extraction.raw.iban || '') + '".',
      { risk: 40 });
    if (iban.formatOk) {
      collector.add('FMT_IBAN_CHECKSUM', group, 'Dígitos de controlo do IBAN (mod 97)',
        iban.checksumOk ? 'pass' : 'fail',
        iban.checksumOk ? 'Checksum ISO 13616 correto.' : 'O checksum mod 97 do IBAN falha.',
        { risk: 45 });
      const recipientBank = parsed.recipientIban.slice(4, 8);
      const recipientBankName = config.knownBankCodes[recipientBank];
      collector.add('FMT_IBAN_BANK', group, 'Código do banco do IBAN reconhecido',
        recipientBankName ? 'pass' : 'warn',
        recipientBankName ? 'Banco ' + recipientBankName + ' (' + recipientBank + ').' : 'Código de banco ' + recipientBank + ' fora da lista local.',
        { risk: 10 });
    }
  }

  const transactionOk = isValidTransactionNumber(parsed.transactionNumber);
  collector.add('FMT_TRANSACTION', group, 'Número de transação (5 a 12 dígitos)',
    transactionOk ? 'pass' : 'fail',
    transactionOk ? 'Transação ' + parsed.transactionNumber + '.' : 'Valor inválido: "' + parsed.transactionNumber + '".',
    { risk: 40 });

  if (extraction.account) {
    const cardOk = isMaskedCardShapeValid(extraction.account);
    collector.add('FMT_PAYER_ACCOUNT', group, 'Conta e cartão do ordenante bem formados',
      cardOk ? 'pass' : 'fail',
      cardOk ? 'Conta de 21 dígitos e cartão mascarado no formato esperado.' : 'Formato do rodapé inesperado.',
      { risk: 30 });

    if (extraction.bankFromText) {
      const consistent = extraction.bankFromText.code === extraction.account.bankCode;
      collector.add('FMT_BANK_CONSISTENCY', group, 'Banco do cabeçalho coincide com a conta',
        consistent ? 'pass' : 'fail',
        consistent
          ? extraction.bankFromText.name + ' e conta ' + extraction.account.bankCode + ' são consistentes.'
          : 'O texto indica ' + extraction.bankFromText.name + ' mas a conta pertence ao banco ' + extraction.account.bankCode + '.',
        { risk: 60 });
    }
  }
}

function checkTimingLayer(collector, extraction, signature, config) {
  const group = 'Coerência temporal';
  const operationDate = extraction.parsed.operationDate;

  if (!operationDate) {
    collector.add('TIME_FORMAT', group, 'Data e hora da operação legíveis', 'fail',
      'Data-Hora inválida: "' + (extraction.raw.dataHora || '') + '".', { risk: 50 });
    return;
  }

  const now = Date.now();
  const operationMs = operationDate.getTime();
  const notFuture = operationMs <= now + config.futureToleranceSeconds * 1000;
  collector.add('TIME_FUTURE', group, 'Operação não está no futuro',
    notFuture ? 'pass' : 'fail',
    notFuture ? 'Data da operação anterior ao momento atual.' : 'A data da operação está no futuro.',
    { risk: 70, critical: true });

  if (signature.signingTime) {
    const deltaSeconds = (new Date(signature.signingTime).getTime() - operationMs) / 1000;
    if (deltaSeconds < -5) {
      collector.add('TIME_SIGNING', group, 'Assinatura posterior à operação', 'fail',
        'A assinatura (' + signature.signingTime + ') é anterior à operação indicada no texto.', { risk: 70, critical: true });
    } else if (deltaSeconds > config.maxSignatureDelaySeconds) {
      collector.add('TIME_SIGNING', group, 'Assinatura posterior à operação', 'warn',
        'A assinatura ocorreu ' + Math.round(deltaSeconds) + ' s depois da operação (limite habitual: ' + config.maxSignatureDelaySeconds + ' s).', { risk: 30 });
    } else {
      collector.add('TIME_SIGNING', group, 'Assinatura posterior à operação', 'pass',
        'Assinado ' + Math.max(0, Math.round(deltaSeconds)) + ' s após a operação.');
    }
  }

  if (config.maxAgeDays > 0) {
    const ageDays = (now - operationMs) / 86400000;
    collector.add('TIME_AGE', group, 'Comprovativo dentro do prazo aceite',
      ageDays <= config.maxAgeDays ? 'pass' : 'warn',
      ageDays <= config.maxAgeDays
        ? 'Idade: ' + ageDays.toFixed(1) + ' dias.'
        : 'Comprovativo com ' + ageDays.toFixed(1) + ' dias (máximo ' + config.maxAgeDays + ').',
      { risk: 30 });
  }
}

function checkReplayLayer(collector, replay) {
  const group = 'Antifraude';
  if (replay.error) {
    collector.add('REPLAY_STORE', group, 'Registo anti-duplicados disponível', 'warn',
      'Não foi possível consultar o registo: ' + replay.error, { risk: 15 });
    return;
  }
  if (replay.duplicate) {
    collector.add('REPLAY_DUPLICATE', group, 'Comprovativo ainda não utilizado', 'fail',
      'Já foi submetido por ' + replay.duplicateBy + ' em ' + replay.firstSeenAt + '.', { risk: 60 });
  } else {
    collector.add('REPLAY_DUPLICATE', group, 'Comprovativo ainda não utilizado', 'pass',
      replay.registered ? 'Primeira submissão; registado para evitar reutilização.' : 'Sem duplicados (modo de teste, nada foi registado).');
  }
  if (!replay.persistent) {
    collector.add('REPLAY_PERSISTENCE', group, 'Registo persistente', 'info',
      'O registo anti-duplicados está limitado a esta execução; a faturação confirma também a reserva persistente do comprovativo no Firestore.', { risk: 0 });
  }
}

function decideVerdict(checks) {
  const riskScore = Math.min(100, checks.reduce((sum, check) => sum + check.risk, 0));
  const hasCritical = checks.some((check) => check.critical);
  const hasFail = checks.some((check) => check.status === 'fail');
  const hasWarn = checks.some((check) => check.status === 'warn' && check.risk > 0);

  let status = 'VALIDO';
  if (hasCritical || riskScore >= 100) {
    status = 'INVALIDO';
  } else if (hasFail || hasWarn || riskScore >= 20) {
    status = 'SUSPEITO';
  }
  return { status, riskScore };
}

function describeVerdict(status, checks) {
  const problems = checks.filter((check) => check.status !== 'pass' && check.risk > 0);
  if (status === 'VALIDO') {
    return 'Todas as verificações passaram: o PDF foi emitido pelo MULTICAIXA Express e não foi alterado.';
  }
  if (status === 'INVALIDO') {
    return 'O comprovativo falhou verificações críticas e deve ser rejeitado.';
  }
  return problems.length
    ? 'Alguns pontos não puderam ser confirmados; recomenda-se verificar o extrato bancário antes de aceitar.'
    : 'Verificação inconclusiva.';
}

function buildReceiptData(extraction, signature, bankName) {
  const parsed = extraction.parsed;
  return {
    dataHora: parsed.operationDate ? extraction.raw.dataHora : null,
    dataHoraIso: parsed.operationDate ? parsed.operationDate.toISOString() : null,
    operacao: parsed.operation || null,
    destinatario: parsed.recipientName || null,
    iban: parsed.recipientIban ? formatIbanForDisplay(parsed.recipientIban) : null,
    telemovelDestinatario: parsed.recipientPhone ? formatMobileForDisplay(parsed.recipientPhone) : null,
    montante: parsed.amount,
    comissao: parsed.commission,
    imposto: parsed.tax,
    total: parsed.total,
    montanteFormatado: formatKwanza(parsed.amount),
    totalFormatado: formatKwanza(parsed.total),
    numeroTransacao: parsed.transactionNumber || null,
    mensagem: parsed.message || null,
    bancoOrdenante: bankName,
    contaOrdenante: extraction.account ? extraction.account.nib : null,
    cartaoOrdenante: extraction.account ? extraction.account.cardBin + '******' + extraction.account.cardLast4 : null,
    assinadoEm: signature.signingTime
  };
}

async function verifyReceipt(pdfBuffer, options) {
  const settings = options || {};
  const config = settings.config || loadVerifierConfig();
  const collector = createCheckCollector();
  const fileHash = sha256Hex(pdfBuffer);

  const signature = analyzeDigitalSignature(pdfBuffer, config);

  let text = '';
  let info = {};
  let textError = null;
  try {
    const read = await readPdfText(pdfBuffer);
    text = read.text;
    info = read.info;
  } catch (error) {
    textError = error.message;
  }

  const structure = inspectPdfStructure(pdfBuffer, info);
  checkSignatureLayer(collector, signature, config);
  checkMetadataLayer(collector, structure, signature);

  let extraction = null;
  if (textError || !text.trim()) {
    collector.add('TEXT_EXTRACT', 'Extração de campos', 'Texto extraível do PDF', 'fail',
      textError ? 'Falha ao ler o PDF: ' + textError : 'O PDF não contém texto extraível (pode ser uma imagem ou captura de ecrã).',
      { risk: 100, critical: true });
  } else {
    extraction = extractReceiptFields(text, config);
    checkFieldExtractionLayer(collector, extraction, config);
    checkMathLayer(collector, extraction);
    checkFormatLayer(collector, extraction, config);
    checkTimingLayer(collector, extraction, signature, config);
  }

  const baseVerdict = decideVerdict(collector.checks);

  let replay = { store: 'não consultado', persistent: false, registered: false, duplicate: false, duplicateBy: null, firstSeenAt: null, error: null };
  if (baseVerdict.status !== 'INVALIDO') {
    const transactionKey = extraction && extraction.parsed.transactionNumber
      ? buildTransactionFingerprint({
          payerNib: extraction.account ? extraction.account.nib : '',
          transactionNumber: extraction.parsed.transactionNumber,
          operationIso: extraction.parsed.operationDate ? extraction.parsed.operationDate.toISOString() : '',
          total: extraction.parsed.total,
          operation: extraction.parsed.operation
        })
      : null;
    replay = await evaluateReplay(config, { fileHash, transactionKey }, { dryRun: Boolean(settings.dryRun) }, settings.store);
    checkReplayLayer(collector, replay);
  }

  const verdict = decideVerdict(collector.checks);
  const bankName = extraction && extraction.account
    ? config.knownBankCodes[extraction.account.bankCode] || (extraction.bankFromText ? extraction.bankFromText.name : 'Banco ' + extraction.account.bankCode)
    : extraction && extraction.bankFromText ? extraction.bankFromText.name : null;

  const reasons = collector.checks
    .filter((check) => check.status !== 'pass' && check.risk > 0)
    .sort((left, right) => right.risk - left.risk)
    .map((check) => ({ id: check.id, severity: check.status === 'fail' ? 'erro' : 'aviso', message: check.label + ': ' + check.detail }));

  return {
    status: verdict.status,
    riskScore: verdict.riskScore,
    summary: describeVerdict(verdict.status, collector.checks),
    reasons,
    checks: collector.checks.map((check) => ({
      id: check.id,
      group: check.group,
      label: check.label,
      status: check.status,
      detail: check.detail
    })),
    data: extraction ? buildReceiptData(extraction, signature, bankName) : null,
    signature: {
      present: signature.present,
      digestAlgorithm: signature.digestAlgorithm,
      integrityOk: signature.digestMatches && signature.signatureValid && signature.coversWholeFile,
      signingTime: signature.signingTime,
      signer: signature.signer
        ? {
            commonName: signature.signer.commonName,
            organization: signature.signer.organization,
            issuer: signature.signer.issuerCommonName,
            fingerprintSha256: signature.signer.fingerprintSha256,
            pinned: signature.signerPinned
          }
        : null
    },
    file: {
      name: settings.fileName || null,
      sizeBytes: pdfBuffer.length,
      sha256: fileHash
    },
    antiReplay: {
      store: replay.store,
      persistent: replay.persistent,
      registered: replay.registered,
      duplicate: replay.duplicate,
      duplicateBy: replay.duplicateBy,
      firstSeenAt: replay.firstSeenAt
    },
    notice: 'Esta verificação prova que o PDF foi emitido pelo MULTICAIXA Express e não foi alterado. Não prova que o dinheiro chegou à sua conta: confirme sempre no extrato.',
    analyzedAt: new Date().toISOString()
  };
}

module.exports = { verifyReceipt };
