import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const repoRoot = path.resolve(import.meta.dirname, '../../../..');

function transpile(source) {
  const result = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ES2022,
      target: ts.ScriptTarget.ES2022,
    },
  });
  return result.outputText;
}

function writeModule(directory, name, source) {
  const file = path.join(directory, name);
  fs.writeFileSync(file, source);
  return file;
}

/**
 * Load an edge function module with its handler captured and the named
 * functions exported. The function bodies are the source on disk, so a cap
 * added there changes what these tests call.
 */
export async function loadEdgeFunction(relativePath, { exports, rewrite }) {
  const sourcePath = path.join(repoRoot, relativePath);
  let source = fs.readFileSync(sourcePath, 'utf8');
  if (!source.includes('Deno.serve(async (req: Request) => {')) {
    throw new Error(`Could not find the request handler in ${relativePath}`);
  }
  source = source.replace(
    'Deno.serve(async (req: Request) => {',
    'export async function handleRequest(req: Request) {',
  );
  source += `\nexport { ${exports.join(', ')} };\n`;
  if (rewrite) source = rewrite(source);

  // The generated module has to live inside the repo so Node can resolve
  // packages such as xlsx from the project node_modules.
  const directory = fs.mkdtempSync(path.join(repoRoot, 'supabase/functions/.edge-test-build-'));
  const storageSource = fs.readFileSync(
    path.join(repoRoot, 'supabase/functions/shared/storage.ts'),
    'utf8',
  );
  writeModule(directory, 'storage.mjs', transpile(storageSource));
  const moduleFile = writeModule(directory, 'module.mjs', transpile(source));
  try {
    return await import(pathToFileURL(moduleFile).href);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

export function mockDownload(bytes) {
  let sizeReads = 0;
  return {
    get size() {
      sizeReads += 1;
      return bytes.byteLength;
    },
    get sizeReads() {
      return sizeReads;
    },
    arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    text() {
      return Promise.resolve(new TextDecoder().decode(bytes));
    },
  };
}

export function createExtractClient({ document, section, file }) {
  const updates = [];
  const client = {
    from(table) {
      const api = {
        update(values) {
          updates.push({ table, values: { ...values } });
          return api;
        },
        select() {
          return api;
        },
        eq() {
          return api;
        },
        single() {
          if (table === 'grant_application_section') {
            return Promise.resolve({ data: section ?? null, error: section ? null : { message: 'missing section' } });
          }
          return Promise.resolve({ data: document, error: null });
        },
      };
      return api;
    },
    storage: {
      from() {
        return {
          download() {
            return Promise.resolve({ data: file, error: null });
          },
        };
      },
    },
    rpc() {
      return Promise.resolve({ data: null, error: null });
    },
  };
  return { client, updates };
}
