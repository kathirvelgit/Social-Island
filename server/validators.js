'use strict';

const GENDERS = [
  { id: 'male', label: 'Male' },
  { id: 'female', label: 'Female' },
  { id: 'other', label: 'Other' },
];

const LANGUAGES = [
  { id: 'english', label: 'English' },
  { id: 'tamil', label: 'Tamil' },
  { id: 'hindi', label: 'Hindi' },
  { id: 'telugu', label: 'Telugu' },
  { id: 'malayalam', label: 'Malayalam' },
  { id: 'kannada', label: 'Kannada' },
  { id: 'other', label: 'Other' },
];

const REPORT_REASONS = [
  { id: 'spam', label: 'Spam or advertising' },
  { id: 'abuse', label: 'Abuse or harassment' },
  { id: 'nudity', label: 'Sexual or nude content' },
  { id: 'scam', label: 'Scam or asking for money' },
  { id: 'minor', label: 'Seems under 18' },
];

const GENDER_IDS = GENDERS.map((g) => g.id);
const LANGUAGE_IDS = LANGUAGES.map((l) => l.id);
const REASON_IDS = REPORT_REASONS.map((r) => r.id);

const RESERVED_NAMES = ['admin', 'administrator', 'moderator', 'mod', 'support', 'staff', 'system', 'socialisland', 'social_island', 'official', 'root'];

function fail(error) {
  return { ok: false, error };
}

function validateUsername(value) {
  if (typeof value !== 'string') return fail('Enter a username.');
  const name = value.trim();
  if (name.length < 3 || name.length > 20) return fail('Username must be 3 to 20 characters.');
  if (!/^[A-Za-z0-9_]+$/.test(name)) return fail('Username can only use letters, numbers and underscore.');
  if (RESERVED_NAMES.includes(name.toLowerCase())) return fail('That username is reserved. Pick another one.');
  return { ok: true, value: name };
}

function validatePassword(value) {
  if (typeof value !== 'string') return fail('Enter a password.');
  if (value.length < 8) return fail('Password must be at least 8 characters.');
  if (value.length > 128) return fail('Password is too long (max 128 characters).');
  return { ok: true, value };
}

// dob must look like YYYY-MM-DD (what <input type="date"> sends).
function ageFromDob(dob, now = Date.now()) {
  if (typeof dob !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dob)) return null;
  const [y, m, d] = dob.split('-').map(Number);
  const birth = new Date(Date.UTC(y, m - 1, d));
  if (birth.getUTCFullYear() !== y || birth.getUTCMonth() !== m - 1 || birth.getUTCDate() !== d) return null;
  const today = new Date(now);
  if (birth.getTime() > today.getTime()) return null;
  let age = today.getUTCFullYear() - y;
  const hadBirthday =
    today.getUTCMonth() > m - 1 || (today.getUTCMonth() === m - 1 && today.getUTCDate() >= d);
  if (!hadBirthday) age -= 1;
  return age;
}

function validateDob(dob, minAge, now = Date.now()) {
  const age = ageFromDob(dob, now);
  if (age === null) return fail('Enter a valid date of birth.');
  if (age > 100) return fail('Enter a valid date of birth.');
  if (age < minAge) return fail(`You must be ${minAge} or older to use Social Island.`);
  return { ok: true, value: age };
}

function validateGender(value) {
  return GENDER_IDS.includes(value) ? { ok: true, value } : fail('Choose your gender.');
}

function validateLanguage(value) {
  return LANGUAGE_IDS.includes(value) ? { ok: true, value } : fail('Choose your language.');
}

// Who you want to chat with.
function validateWantGender(value) {
  return value === 'any' || value === 'male' || value === 'female'
    ? { ok: true, value }
    : fail('Choose who you want to chat with.');
}

function validateWantLanguage(value) {
  return value === 'any' || LANGUAGE_IDS.includes(value) ? { ok: true, value } : fail('Choose a language.');
}

module.exports = {
  GENDERS,
  LANGUAGES,
  REPORT_REASONS,
  GENDER_IDS,
  LANGUAGE_IDS,
  REASON_IDS,
  validateUsername,
  validatePassword,
  validateDob,
  ageFromDob,
  validateGender,
  validateLanguage,
  validateWantGender,
  validateWantLanguage,
};
