'use strict';

const {randomUUID} = require('node:crypto');
const {link, lstat, mkdir, open, readFile, readdir, unlink} = require('node:fs/promises');
const {join} = require('node:path');

async function syncDirectory(directory) {
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function createRecoveryStore(directory) {
  const pathFor = id => join(directory, `environment-${id}.json`);

  return {
    async list() {
      try {
        const names = await readdir(directory);
        return names.flatMap(name => {
          const match = /^environment-([1-9]\d*)\.json$/.exec(name);
          const id = Number(match?.[1]);
          return Number.isSafeInteger(id) ? [id] : [];
        }).sort((a, b) => a - b);
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    },
    async has(id) {
      try {
        await lstat(pathFor(id));
        return true;
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
    },
    async save(id, record) {
      await mkdir(directory, {recursive: true, mode: 0o700});
      const temporary = join(directory, `.${randomUUID()}.tmp`);
      const handle = await open(temporary, 'wx', 0o600);
      try {
        try {
          await handle.writeFile(JSON.stringify(record), 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        // Publish the fsynced snapshot atomically and never overwrite an existing recovery record.
        await link(temporary, pathFor(id));
        await syncDirectory(directory);
      } finally {
        await unlink(temporary);
      }
    },
    async load(id) {
      return JSON.parse(await readFile(pathFor(id), 'utf8'));
    },
    async remove(id) {
      await unlink(pathFor(id));
      await syncDirectory(directory);
    },
  };
}

module.exports = {createRecoveryStore};
