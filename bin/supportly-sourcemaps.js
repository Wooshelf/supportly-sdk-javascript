#!/usr/bin/env node

/**
 * Supportly Source Map Upload CLI
 *
 * Usage:
 *   npx supportly-sourcemaps upload \
 *     --api-key=<key> \
 *     --project-id=<id> \
 *     --release=1.0.0 \
 *     --url-prefix=https://app.example.com \
 *     --dir=./dist \
 *     [--host=https://api.supportly.io]
 *
 * Finds all .map files in --dir and uploads them to the Supportly API.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = {};
  const positional = [];

  for (const arg of argv) {
    if (arg.startsWith('--')) {
      const [key, ...rest] = arg.slice(2).split('=');
      args[key] = rest.length ? rest.join('=') : true;
    } else {
      positional.push(arg);
    }
  }

  return { args, positional };
}

// ---------------------------------------------------------------------------
// File discovery
// ---------------------------------------------------------------------------

function findMapFiles(dir) {
  const results = [];

  function walk(currentDir) {
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      console.error(`  Warning: cannot read directory ${currentDir}: ${err.message}`);
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.map')) {
        results.push(fullPath);
      }
    }
  }

  walk(dir);
  return results;
}

// ---------------------------------------------------------------------------
// Multipart upload
// ---------------------------------------------------------------------------

function buildMultipartBody(fields, filePath, fileFieldName) {
  const boundary = '----SupportlyBoundary' + Date.now().toString(36) + Math.random().toString(36).slice(2);
  const parts = [];

  // Add text fields
  for (const [key, value] of Object.entries(fields)) {
    parts.push(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${key}"\r\n\r\n` +
      `${value}\r\n`
    );
  }

  // Add file field
  const fileContent = fs.readFileSync(filePath);
  const fileName = path.basename(filePath);
  const fileHeader =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="${fileFieldName}"; filename="${fileName}"\r\n` +
    `Content-Type: application/json\r\n\r\n`;
  const fileTrailer = `\r\n`;

  // Build final body as Buffer
  const textParts = Buffer.from(parts.join(''), 'utf-8');
  const headerBuf = Buffer.from(fileHeader, 'utf-8');
  const trailerBuf = Buffer.from(fileTrailer, 'utf-8');
  const closingBoundary = Buffer.from(`--${boundary}--\r\n`, 'utf-8');

  const body = Buffer.concat([textParts, headerBuf, fileContent, trailerBuf, closingBoundary]);

  return { body, boundary };
}

function uploadFile(host, projectId, apiKey, release, fileUrl, filePath) {
  return new Promise((resolve, reject) => {
    const fields = {
      release,
      file_url: fileUrl,
    };

    const { body, boundary } = buildMultipartBody(fields, filePath, 'file');

    const url = new URL(`${host}/api/v1/projects/${projectId}/sourcemaps`);
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;

    const options = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname,
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length,
      },
    };

    const req = transport.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode === 201) {
          try {
            resolve(JSON.parse(data));
          } catch {
            resolve({ status: 'ok' });
          }
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${data}`));
        }
      });
    });

    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const { args, positional } = parseArgs(process.argv.slice(2));
  const command = positional[0];

  if (command !== 'upload') {
    console.log('Supportly Source Map CLI');
    console.log('');
    console.log('Usage:');
    console.log('  supportly-sourcemaps upload \\');
    console.log('    --api-key=<token> \\');
    console.log('    --project-id=<uuid> \\');
    console.log('    --release=<version> \\');
    console.log('    --url-prefix=<base-url> \\');
    console.log('    --dir=<build-output-dir> \\');
    console.log('    [--host=<api-base-url>]');
    console.log('');
    console.log('Options:');
    console.log('  --api-key       JWT token or API key for authentication');
    console.log('  --project-id    The Supportly project UUID');
    console.log('  --release       Release/version string (e.g. "1.2.3")');
    console.log('  --url-prefix    Base URL where assets are served (e.g. "https://app.example.com")');
    console.log('  --dir           Directory containing .map files');
    console.log('  --host          Supportly API host (default: http://localhost:8000)');
    process.exit(command ? 1 : 0);
  }

  // Validate required arguments
  const required = ['api-key', 'project-id', 'release', 'url-prefix', 'dir'];
  const missing = required.filter((k) => !args[k]);
  if (missing.length > 0) {
    console.error(`Error: Missing required arguments: ${missing.map((k) => `--${k}`).join(', ')}`);
    process.exit(1);
  }

  const apiKey = args['api-key'];
  const projectId = args['project-id'];
  const release = args['release'];
  const urlPrefix = args['url-prefix'].replace(/\/$/, ''); // remove trailing slash
  const dir = path.resolve(args['dir']);
  const host = (args['host'] || 'http://localhost:8000').replace(/\/$/, '');

  // Verify directory exists
  if (!fs.existsSync(dir)) {
    console.error(`Error: Directory not found: ${dir}`);
    process.exit(1);
  }

  // Find all .map files
  console.log(`Searching for .map files in ${dir} ...`);
  const mapFiles = findMapFiles(dir);

  if (mapFiles.length === 0) {
    console.log('No .map files found.');
    process.exit(0);
  }

  console.log(`Found ${mapFiles.length} source map file(s).`);
  console.log(`Uploading to ${host} for project ${projectId}, release ${release}`);
  console.log('');

  let successCount = 0;
  let failCount = 0;

  for (const mapFile of mapFiles) {
    // Derive the file URL from the map file path relative to the dir
    const relativePath = path.relative(dir, mapFile);
    // The .map corresponds to a .js file — strip .map to get the JS URL
    const jsRelative = relativePath.replace(/\.map$/, '');
    const fileUrl = `${urlPrefix}/${jsRelative.replace(/\\/g, '/')}`;

    const displayName = path.basename(mapFile);
    const sizeKb = (fs.statSync(mapFile).size / 1024).toFixed(1);

    process.stdout.write(`  Uploading ${displayName} (${sizeKb} KB) ... `);

    try {
      await uploadFile(host, projectId, apiKey, release, fileUrl, mapFile);
      console.log('OK');
      successCount++;
    } catch (err) {
      console.log(`FAILED: ${err.message}`);
      failCount++;
    }
  }

  console.log('');
  console.log(`Done. ${successCount} uploaded, ${failCount} failed.`);
  process.exit(failCount > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Unexpected error:', err);
  process.exit(1);
});
