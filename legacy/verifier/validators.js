function computeIbanMod97(compactIban) {
  const rearranged = compactIban.slice(4) + compactIban.slice(0, 4);
  let remainder = 0;
  for (let index = 0; index < rearranged.length; index += 1) {
    const character = rearranged[index];
    const expanded = /[A-Z]/.test(character) ? String(character.charCodeAt(0) - 55) : character;
    for (let digitIndex = 0; digitIndex < expanded.length; digitIndex += 1) {
      remainder = (remainder * 10 + Number(expanded[digitIndex])) % 97;
    }
  }
  return remainder;
}

function validateAngolanIban(compactIban) {
  if (!/^AO\d{23}$/.test(compactIban)) {
    return { formatOk: false, checksumOk: false };
  }
  return { formatOk: true, checksumOk: computeIbanMod97(compactIban) === 1 };
}

function formatIbanForDisplay(compactIban) {
  return compactIban.match(/.{1,4}/g).join('.');
}

function isValidAngolanMobile(digits) {
  return /^9\d{8}$/.test(digits);
}

function formatMobileForDisplay(digits) {
  return digits.replace(/^(\d{3})(\d{3})(\d{3})$/, '$1 $2 $3');
}

function isValidTransactionNumber(value) {
  return /^\d{5,12}$/.test(value);
}

function isMaskedCardShapeValid(account) {
  return Boolean(account) && /^\d{6}$/.test(account.cardBin) && /^\d{4}$/.test(account.cardLast4);
}

function formatKwanza(value) {
  if (value === null || value === undefined || Number.isNaN(value)) {
    return null;
  }
  const fixed = Math.abs(value).toFixed(2);
  const parts = fixed.split('.');
  const grouped = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return (value < 0 ? '-' : '') + grouped + ',' + parts[1] + ' Kz';
}

function amountsAreEqual(left, right) {
  return Math.round(left * 100) === Math.round(right * 100);
}

module.exports = {
  validateAngolanIban,
  formatIbanForDisplay,
  isValidAngolanMobile,
  formatMobileForDisplay,
  isValidTransactionNumber,
  isMaskedCardShapeValid,
  formatKwanza,
  amountsAreEqual
};
