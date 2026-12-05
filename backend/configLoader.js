const path = require('node:path');

// Every module loads configuration through here rather than requiring
// ./config directly, so a whole run (ingest, archive init, verification)
// can be pointed at a scratch copy of the mail and a scratch archive by
// setting MAIL_ARCHIVE_CONFIG to another config file -- without anything
// leaking into the real locations/ or archive/ directories.
const overridePath = process.env.MAIL_ARCHIVE_CONFIG;

// eslint-disable-next-line import-x/no-dynamic-require
module.exports = require(overridePath ? path.resolve(overridePath) : './config');
