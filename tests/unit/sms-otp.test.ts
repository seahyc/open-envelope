import { describe, it, expect } from 'vitest';
import { looksLikeOneTimeCode } from '../../src/server/services/context/sms-otp.js';

describe('one-time code detection', () => {
  const codes = [
    'Your OTP is 482913. Valid for 5 minutes. Do not share it with anyone.',
    'OTP 482913 for SGD 120.00 transaction at ONLINE SHOP with card ending 5678. Do not share.',
    'Use 482913 as your one-time password to log in. Never share it.',
    'Your Example Bank verification code is 482913',
    '482913 is your Example verification code.',
    '482 913 is your Example code',
    'G-482913 is your verification code.',
    'Use 482913 to log in to Example Shop',
    'Enter 4829 to verify your mobile number',
    'Your security code: 48291375',
    'Your login code is A1B2C3',
    'TAC 482913 for transfer to ALEX TAN. Never share your TAC.',
    'Authentication code 482913 expires in 3 mins',
    'Your PIN is 4829',
    'Approval code 482913 for your purchase of SGD 20.00',
    '您的验证码是 482913，请勿告诉他人',
    'Kode OTP Anda 482913. Jangan berikan kepada siapa pun.',
  ];

  const notCodes = [
    'Your card ending 1234 was used for SGD 45.67 at COFFEE SHOP on 11 Dec 16:52 (SGT). If unauthorised, call 1800 111 1111.',
    'Card ending 2345 was charged SGD 125.50 at GROCERY STORE ORCHARD on 11/12/26 16:52. Never share your OTP or PIN.',
    'A transaction of SGD 2000 was made with your Card ending 5678 at FURNITURE STORE on 11 Dec 2026. Never reveal your OTP.',
    'You made a PayNow transfer of SGD 50.00 to ALEX TAN on 11/12/26. Ref 12345678.',
    'Account 123-45678-9 was credited with SGD 2000.00 on 11 Dec 2026.',
    'Your card **** 1234 was charged USD 20.00 at ONLINE SHOP. Txn ID 87654321',
    'Enjoy 10% cashback with promo code 2026 this weekend. T&Cs apply.',
    'Your order is on the way. Tracking code 48291375.',
    'Never share your OTP with anyone. Bank staff will never ask for it.',
    'Your bill of SGD 88.00 is due on 20 Dec 2026. Call 6111 1111 for help.',
    '',
  ];

  it.each(codes)('treats %j as a one-time code', (text) => {
    expect(looksLikeOneTimeCode(text)).toBe(true);
  });

  it.each(notCodes)('does not treat %j as a one-time code', (text) => {
    expect(looksLikeOneTimeCode(text)).toBe(false);
  });
});
