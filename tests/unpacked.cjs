// Run the same fixture suite with the actual extension installed in an empty profile.
process.env.SVC_TEST_UNPACKED = '1';
require('./extension.test.cjs');
require('./recovery.test.cjs');
