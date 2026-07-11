#!/usr/bin/env node

/**
 * Compiles MJML templates to HBS (Handlebars) files.
 *
 * Usage: node src/mail/scripts/compile-mjml.js  (or `npm run build:emails`)
 *
 * Reads from:  src/mail/mjml/*.mjml
 * Writes to:   src/mail/templates/*.hbs
 *
 * Handlebars block helpers ({{#if}}, {{else}}, {{/if}}, etc.) are encoded
 * before MJML compilation and restored after, so MJML doesn't strip them.
 * Simple placeholders (e.g., {{name}}) survive MJML compilation natively.
 *
 * Port of projulous-svc's src/mail/scripts/compile-mjml.js, adapted to
 * native ESM (svc is "type": "module" — no `require`/`__dirname` here).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mjml from 'mjml';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MJML_DIR = path.join(__dirname, '..', 'mjml');
const TEMPLATES_DIR = path.join(__dirname, '..', 'templates');

if (!fs.existsSync(TEMPLATES_DIR)) {
  fs.mkdirSync(TEMPLATES_DIR, { recursive: true });
}

/**
 * Encode Handlebars block helpers so MJML doesn't strip them.
 * Matches: {{#if ...}}, {{else}}, {{/if}}, {{#unless ...}}, {{/unless}}, {{#each ...}}, {{/each}}
 */
function encodeHandlebarsBlocks(content) {
  return content.replace(/\{\{(#(?:if|unless|each)\s+[^}]+|\/(?:if|unless|each)|else)\}\}/g, (match) => {
    const encoded = Buffer.from(match).toString('base64');
    return `<!--HBS:${encoded}-->`;
  });
}

/**
 * Restore encoded Handlebars block helpers after MJML compilation.
 */
function restoreHandlebarsBlocks(html) {
  return html.replace(/<!--HBS:([A-Za-z0-9+/=]+)-->/g, (_match, encoded) => Buffer.from(encoded, 'base64').toString('utf8'));
}

const mjmlFiles = fs.readdirSync(MJML_DIR).filter((f) => f.endsWith('.mjml'));

let compiled = 0;
let errors = 0;

for (const file of mjmlFiles) {
  const inputPath = path.join(MJML_DIR, file);
  const outputFile = file.replace('.mjml', '.hbs');
  const outputPath = path.join(TEMPLATES_DIR, outputFile);

  try {
    let mjmlContent = fs.readFileSync(inputPath, 'utf8');

    mjmlContent = encodeHandlebarsBlocks(mjmlContent);

    const result = mjml(mjmlContent, {
      filePath: inputPath,
      minify: false,
      validationLevel: 'soft',
    });

    if (result.errors && result.errors.length > 0) {
      console.warn(`  Warnings for ${file}:`);
      result.errors.forEach((err) => console.warn(`    - ${err.message}`));
    }

    const finalHtml = restoreHandlebarsBlocks(result.html);

    fs.writeFileSync(outputPath, finalHtml, 'utf8');
    console.log(`  ✓ ${file} → ${outputFile}`);
    compiled++;
  } catch (err) {
    console.error(`  ✗ ${file}: ${err.message}`);
    errors++;
  }
}

console.log(`\nCompiled ${compiled} template(s)${errors ? `, ${errors} error(s)` : ''}.`);

if (errors > 0) {
  process.exit(1);
}
