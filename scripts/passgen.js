#!/usr/bin/env node
/**
 * Generates a bcrypt hash for manual `user.password` inserts, using the same
 * technique as UserService.create/adminResetPassword and AuthService
 * (bcrypt, cost factor 10) — see src/user/user.service.ts and
 * src/auth/auth.service.ts.
 *
 * Usage:
 *   node passgen.js <plaintext-password>
 */
const bcrypt = require('bcrypt');

const SALT_ROUNDS = 10;

async function main() {
  const password = process.argv[2];
  if (!password) {
    console.error('Usage: node passgen.js <plaintext-password>');
    process.exit(1);
  }

  const hash = await bcrypt.hash(password, SALT_ROUNDS);
  console.log(hash);
}

main();
