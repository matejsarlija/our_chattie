'use strict';

function digitsOnly(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    return String(value).replace(/\D/g, '');
}

function isValidOib(value) {
    const digits = digitsOnly(value);
    if (!/^\d{11}$/.test(digits)) return false;

    let remainder = 10;
    for (const digit of digits.slice(0, 10)) {
        remainder = (remainder + Number(digit)) % 10;
        if (remainder === 0) remainder = 10;
        remainder = (remainder * 2) % 11;
    }
    return String((11 - remainder) % 10) === digits[10];
}

function validateOib(value) {
    const rawDigits = digitsOnly(value);
    if (!rawDigits) return { oib: null, oibInvalid: null };
    return isValidOib(rawDigits)
        ? { oib: rawDigits, oibInvalid: null }
        : { oib: null, oibInvalid: rawDigits };
}

module.exports = { digitsOnly, isValidOib, validateOib };
