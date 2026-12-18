import { expect } from 'chai';
import sinon from 'sinon';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  cloneDataset,
  mergeConfigs,
  hasFileData,
  hasOriginalSourceFile,
  hasProcessedSourceData,
  isNotFoundError,
  parseTableSelection,
  selectTablesForClone,
  shouldTransferTableFiles
} from '../../../tools/clone-project.mjs';

describe('clone-project table data', function () {
  it('does not upload a zero-byte file', function () {
    expect(hasFileData(Buffer.alloc(0))).to.equal(false);
  });

  it('uploads a file when it contains data', function () {
    expect(hasFileData(Buffer.from('id\n1\n'))).to.equal(true);
  });

  it('does not upload missing file data', function () {
    expect(hasFileData(undefined)).to.equal(false);
  });

  it('recognizes missing downloads without hiding other errors', function () {
    expect(isNotFoundError(Object.assign(new Error('missing'), { status: 404 }))).to.equal(true);
    expect(isNotFoundError(new Error('HTTP 404: Not Found'))).to.equal(true);
    expect(isNotFoundError(new Error('HTTP 500: Failed'))).to.equal(false);
  });

  it('downloads a process result as processed CSV even when s3path exists', function () {
    expect(hasOriginalSourceFile({ type: 'process', s3path: 'raw/script.js' })).to.equal(false);
  });

  it('preserves original-file cloning for ordinary data tables', function () {
    expect(hasOriginalSourceFile({ type: 'data', s3path: 'raw/data.sav' })).to.equal(true);
  });

  it('uses processed data only for data and process cards', function () {
    expect(hasProcessedSourceData({ type: 'data' })).to.equal(true);
    expect(hasProcessedSourceData({ type: 'process' })).to.equal(true);
    expect(hasProcessedSourceData({ type: 'document', fn: '# Inline markdown' })).to.equal(false);
  });

  it('selects any requested combination of table types', function () {
    const tables = [
      { key: 'blue', type: 'data' },
      { key: 'green', type: 'process' },
      { key: 'grey', type: 'document' }
    ];

    expect(selectTablesForClone(tables, 'process,document').map(table => table.key))
      .to.deep.equal(['green', 'grey']);
    expect(selectTablesForClone(tables, 'data').map(table => table.key))
      .to.deep.equal(['blue']);
    expect(selectTablesForClone(tables, 'all')).to.deep.equal(tables);
    expect(selectTablesForClone(tables, 'none')).to.deep.equal([]);
  });

  it('normalizes whitespace and duplicate table-type selectors', function () {
    expect(parseTableSelection(' process, document,process '))
      .to.deep.equal(['process', 'document']);
  });

  it('rejects unknown or conflicting table selectors', function () {
    expect(() => parseTableSelection('green')).to.throw('Invalid table selector: green');
    expect(() => parseTableSelection('all,process')).to.throw('all cannot be combined');
    expect(() => parseTableSelection('none,data')).to.throw('none cannot be combined');
  });

  it('retains the established primary-table selection behavior', function () {
    const tables = [
      { key: 'main', type: 'data' },
      { key: 'other', type: 'data' }
    ];

    expect(selectTablesForClone(tables, 'primary', { primary: 'main' }))
      .to.deep.equal([tables[0]]);
    expect(selectTablesForClone(tables, 'primary', {}))
      .to.deep.equal(tables);
  });

  it('controls file transfer independently from card-definition selection', function () {
    const dataset = { primary: 'main' };

    expect(shouldTransferTableFiles({ key: 'main', type: 'data' }, 'document', dataset))
      .to.equal(false);
    expect(shouldTransferTableFiles({ key: 'clean', type: 'process' }, 'document', dataset))
      .to.equal(false);
    expect(shouldTransferTableFiles({ key: 'survey.docx', type: 'document' }, 'document', dataset))
      .to.equal(true);
    expect(shouldTransferTableFiles({ key: 'main', type: 'data' }, 'all', dataset))
      .to.equal(true);
    expect(shouldTransferTableFiles({ key: 'survey.docx', type: 'document' }, 'none', dataset))
      .to.equal(false);
  });
});


describe('clone-project destination creation', function () {
  function clients() {
    return {
      source: { getDataset: sinon.stub().resolves({ _id: 'source', name: 'Example' }) },
      dest: {
        updateDataset: sinon.stub().resolves({ _id: 'destination' }),
        createDataset: sinon.stub().resolves({ _id: 'created' })
      }
    };
  }

  for (const error of [
    new Error('HTTP 404: Not Found'),
    Object.assign(new Error('Not Found'), { status: 404 })
  ]) {
    it(`creates a missing destination for ${error.message}`, async function () {
      const { source, dest } = clients();
      dest.updateDataset.rejects(error);
      const result = await cloneDataset(source, dest, 'source', 'destination', false);
      expect(dest.createDataset.calledOnceWithExactly({ _id: 'destination', name: 'Example' }))
        .to.equal(true);
      expect(result.destId).to.equal('created');
    });
  }

  it('updates an existing destination without creating another project', async function () {
    const { source, dest } = clients();
    const result = await cloneDataset(source, dest, 'source', 'destination', false);
    expect(dest.updateDataset.calledOnceWithExactly('destination', {
      _id: 'destination', name: 'Example'
    })).to.equal(true);
    expect(dest.createDataset.called).to.equal(false);
    expect(result.destId).to.equal('destination');
  });

  it('surfaces update failures without attempting creation', async function () {
    const { source, dest } = clients();
    dest.updateDataset.rejects(new Error('HTTP 403: Forbidden'));
    let error;
    try { await cloneDataset(source, dest, 'source', 'destination', false); }
    catch (err) { error = err; }
    expect(error?.message).to.equal('Failed to update dataset on DEST: HTTP 403: Forbidden');
    expect(dest.createDataset.called).to.equal(false);
  });

  it('surfaces a failed creation', async function () {
    const { source, dest } = clients();
    dest.updateDataset.rejects(new Error('HTTP 404: Not Found'));
    dest.createDataset.rejects(new Error('HTTP 500: Failed'));
    let error;
    try { await cloneDataset(source, dest, 'source', 'destination', false); }
    catch (err) { error = err; }
    expect(error?.message).to.equal('Failed to create dataset on DEST: HTTP 500: Failed');
  });
});

describe('clone-project selector configuration', function () {
  it('defaults absent selectors and honors CLI precedence', function () {
    const defaults = mergeConfigs(null, {});
    expect(defaults.dataTables).to.equal('primary');
    expect(defaults.tableFiles).to.equal('all');
    for (const key of ['dataTables', 'tableFiles']) {
      expect(mergeConfigs({ [key]: 'document' }, {})[key]).to.equal('document');
      expect(mergeConfigs({ [key]: 'document' }, { [key]: 'none' })[key]).to.equal('none');
    }
  });

  for (const key of ['dataTables', 'tableFiles']) {
    for (const value of ['', null, false, 0]) {
      it(`preserves and rejects explicit ${JSON.stringify(value)} for ${key}`, function () {
        for (const config of [
          mergeConfigs({ [key]: value }, {}),
          mergeConfigs({ [key]: 'all' }, { [key]: value })
        ]) {
          expect(config[key]).to.equal(value);
          expect(() => parseTableSelection(config[key])).to.throw('Invalid table selector');
        }
      });
    }
  }

  for (const flag of ['--data-tables', '--table-files']) {
    it(`rejects an empty ${flag} at the CLI boundary`, function () {
      const result = spawnSync(process.execPath, [
        fileURLToPath(new URL('../../../tools/clone-project.mjs', import.meta.url)),
        '--dataset-id', 'test-dataset', '--source-api-key', 'test-key',
        '--source-host', 'http://127.0.0.1:1', flag, ''
      ], { encoding: 'utf8', timeout: 5000 });
      expect(result.error).to.equal(undefined);
      expect(result.status).to.equal(1);
      expect(result.stderr).to.include(`Invalid ${flag} value`);
      expect(result.stderr).to.include('Invalid table selector');
      expect(result.stderr).not.to.include('Clone Failed');
    });
  }
});
