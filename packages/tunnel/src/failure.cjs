// Lightweight error helper without external i18n dependencies.
const format = (key, params) => {
  if (!params || !Object.keys(params).length) return String(key);
  const details = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(', ');
  return details ? `${key} (${details})` : String(key);
};

const phrase = (key, params) => (params ? { key, params } : { key });

const failure = (key, params, more) =>
  Object.assign(new Error(format(key, params)), { phrase: phrase(key, params) }, more);

const failureOf = (words, more) =>
  typeof words === 'string' ? failure(words, undefined, more) : failure(words.key, words.params, more);

module.exports = { failure, failureOf, phrase, format };
