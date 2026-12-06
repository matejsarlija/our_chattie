'use strict';

const { digitsOnly, isValidOib, validateOib } = require('../court-analysis/utils/oibValidator');

describe('Croatian OIB MOD 11,10 validation', () => {
    test('validates 11 digits and preserves invalid raw digits', () => {
        expect(isValidOib('66124057408')).toBe(true);
        expect(isValidOib('08697489827')).toBe(true);
        expect(validateOib('8697489827')).toEqual({ oib: null, oibInvalid: '8697489827' });
        expect(validateOib('08697489828')).toEqual({ oib: null, oibInvalid: '08697489828' });
        expect(validateOib('')).toEqual({ oib: null, oibInvalid: null });
        expect(digitsOnly('OIB: 869-748-9827')).toBe('8697489827');
    });
});
