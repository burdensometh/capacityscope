#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { listen } from './api.js';
import { Controller } from './drill/controller.js';
import { actionTimeline, runEvidence, stageEvidence } from './evidence/inspection.js';
import { InputError, ensure, fields, identifier, integer, object, text, message } from './inputs.js';
import { exportV1Run, importV1Run, verifyArchive } from './store/archive.js';
import { normalizeEncoding, v1Encoding } from './store/blocks.js';
import type { BlockEncoding } from './store/blocks.js';
import { recoverWriter } from './store/journal.js';
import { runView } from './store/projection.js';
import { journalPath, openRun } from './store/repository.js';
import { graphRevision } from './topology/model.js';

const help = [
  'capacityscope serve [--config path]',
  'capacityscope graph-add --input graph.json [--config path]',
  'capacityscope history --id run [--through seq] [--config path]',
  'capacityscope evidence --id run [--stage stage] [--config path]',
  'capacityscope actions --id drill [--config path]',
  'capacityscope export-v1 --output directory [--through seq] [--config path]',
  'capacityscope verify-v1 --input directory',
  'capacityscope import-v1 --input directory [--config path]',
  'capacityscope recover-writer [--config path]',
].join('\n');

interface Config {
  data: string;
  fixtures: string;
  port: number;
  reconcile: boolean;
  encoding: BlockEncoding;
}

async function config(file?: string): Promise<Config> {
  const path = file === undefined ? undefined : resolve(file);
  const base = path === undefined ? process.cwd() : dirname(path);
  const raw = path === undefined ? {} : object(JSON.parse(await readFile(path, 'utf8')), 'configuration');
  fields(raw, ['data', 'fixtures', 'port', 'reconcile', 'encoding', 'blockEncoding', 'blocks', 'compact']);
  ensure(raw.reconcile === undefined || typeof raw.reconcile === 'boolean', 'reconcile must be a boolean');
  ensure(raw.compact === undefined || typeof raw.compact === 'boolean', 'compact must be a boolean');
  const encoding = normalizeEncoding(raw.compact ?? raw.blockEncoding ?? raw.blocks ?? raw.encoding ?? v1Encoding);
  return {
    data: resolve(base, text(raw.data ?? 'var/controller', 'data directory', 512)),
    fixtures: resolve(base, text(raw.fixtures ?? 'var/fixtures', 'fixtures directory', 512)),
    port: integer(raw.port ?? 8680, 'port', 0, 65535),
    reconcile: raw.reconcile === undefined ? true : raw.reconcile,
    encoding,
  };
}

class Args {
  private readonly items = new Map<string, string>();

  constructor(options: string[]) {
    for (let i = 0; i < options.length; i += 2) {
      const key = options[i]!;
      const value = options[i + 1];
      ensure(/^--[a-z]+$/.test(key) && value !== undefined && !value.startsWith('--'),
        'expected options as --name value');
      ensure(!this.items.has(key), 'repeated option ' + key);
      this.items.set(key, value);
    }
  }

  get(key: string): string | undefined {
    const value = this.items.get(key);
    this.items.delete(key);
    return value;
  }

  need(key: string): string {
    const value = this.get(key);
    ensure(value !== undefined, 'missing option ' + key);
    return value;
  }

  seq(): number | undefined {
    const value = this.get('--through');
    if (value === undefined) {
      return undefined;
    }
    ensure(/^\d{1,16}$/.test(value), 'through must be an integer');
    return integer(Number(value), 'through', 1, Number.MAX_SAFE_INTEGER);
  }

  done(): void {
    ensure(this.items.size === 0, 'unknown option ' + this.items.keys().next().value);
  }
}

function out(input: unknown): void {
  process.stdout.write(JSON.stringify(input, null, 2) + '\n');
}

async function serve(settings: Config): Promise<void> {
  const controller = await Controller.open(settings.data, settings.fixtures, { encoding: settings.encoding });
  try {
    if (settings.reconcile) {
      await controller.reconcileRun().catch((error: unknown) => {
        process.stderr.write(JSON.stringify({ recovery: message(error) }) + '\n');
      });
    }
    const http = await listen(controller, settings.port);
    try {
      process.stdout.write(JSON.stringify({ listening: http.origin, ...controller.status() }) + '\n');
      await new Promise<void>(res => {
        const stop = (): void => {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
          res();
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    } finally {
      await http.close();
    }
  } finally {
    await controller.close();
  }
}

async function run(command: string | undefined, options: string[]): Promise<void> {
  if (!command || command === 'help' || command === '--help') {
    process.stdout.write(help + '\n');
    return;
  }
  const args = new Args(options);
  const settings = await config(args.get('--config'));
  switch (command) {
    case 'serve':
      args.done();
      await serve(settings);
      return;
    case 'graph-add': {
      const file = resolve(args.need('--input'));
      args.done();
      const graph = graphRevision(JSON.parse(await readFile(file, 'utf8')));
      const controller = await Controller.open(settings.data, settings.fixtures);
      try {
        out(await controller.publishGraph(graph));
      } finally {
        await controller.close();
      }
      return;
    }
    case 'history': {
      const id = identifier(args.need('--id'), 'run');
      const through = args.seq();
      args.done();
      const { projection, prefix } = await openRun(settings.data, through);
      out({ prefix, run: runView(projection.selected(id)) });
      return;
    }
    case 'evidence': {
      const id = identifier(args.need('--id'), 'run');
      const stage = args.get('--stage');
      args.done();
      const { projection } = await openRun(settings.data);
      const current = projection.selected(id);
      out(stage === undefined ? runEvidence(current) : stageEvidence(current, identifier(stage, 'stage')));
      return;
    }
    case 'actions': {
      const id = identifier(args.need('--id'), 'drill');
      args.done();
      const { projection } = await openRun(settings.data);
      out(actionTimeline(projection.drill(id)));
      return;
    }
    case 'export-v1': {
      const output = resolve(args.need('--output'));
      const seq = args.seq();
      args.done();
      out(await exportV1Run(settings.data, output, seq));
      return;
    }
    case 'verify-v1': {
      const source = resolve(args.need('--input'));
      args.done();
      out(await verifyArchive(source));
      return;
    }
    case 'import-v1': {
      const source = resolve(args.need('--input'));
      args.done();
      out(await importV1Run(source, settings.data));
      return;
    }
    case 'recover-writer':
      args.done();
      out({ recovered: await recoverWriter(journalPath(settings.data)) });
      return;
    default:
      throw new InputError('unknown command ' + command);
  }
}

await run(process.argv[2], process.argv.slice(3)).catch((error: unknown) => {
  process.stderr.write(JSON.stringify({ error: error instanceof InputError ? error.code : 'runtime', message: message(error) }) + '\n');
  process.exitCode = error instanceof InputError ? 2 : 1;
});
