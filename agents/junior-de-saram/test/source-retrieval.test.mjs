import test from 'node:test';
import assert from 'node:assert/strict';
import { retrieveSource } from '../core/source-retrieval.mjs';

test('direct retrieval validates filters, retains links and reports chunk pagination', async () => {
  process.env.DESARAM_TYPESENSE_URL = 'https://db.example';
  process.env.DESARAM_TYPESENSE_SEARCH_KEY = 'test-only-key';
  process.env.DESARAM_DOCUMENT_VIEWER_URL = 'https://docs.example/document.html';
  let search;
  const fetcher = async (url) => {
    if (url.pathname.endsWith('/acts')) return Response.json({ fields: [{name:'text',type:'string'},{name:'act_year',type:'int32',facet:true},{name:'markdown_path',type:'string'},{name:'title',type:'string'}] });
    search = url;
    return Response.json({ found: 15, hits: [{ document: { id:'a-1', title:'Act A', text:'Operative text', markdown_path:'acts/a.md' } }] });
  };
  const data = await retrieveSource({ source:'act', operation:'find', filters:[{field:'act_year',value:2026}], page_size:1 }, {fetcher});
  assert.equal(search.searchParams.get('filter_by'), 'act_year:=2026');
  assert.equal(data.found_chunks,15);
  assert.equal(data.next_page,2);
  assert.match(data.records[0].source_url,/docs.example/);
  await assert.rejects(retrieveSource({ source:'act',operation:'find',filters:[{field:'unknown',value:'x'}] },{fetcher}),/Unsupported filter/);
});

test('full document reads return bounded passages with continuation', async () => {
  process.env.DESARAM_TYPESENSE_URL = 'https://db.example'; process.env.DESARAM_TYPESENSE_SEARCH_KEY = 'test-only-key';
  process.env.DESARAM_FILE_SERVER_URL = 'https://files.example';
  const fetcher = async (url) => {
    const path = String(url);
    if(path.includes('/doc/')) return new Response('0123456789abcdef');
    if(path.endsWith('/acts')) return Response.json({fields:[{name:'text',type:'string'},{name:'markdown_path',type:'string'}]});
    return Response.json({hits:[{document:{id:'a',markdown_path:'acts/a.md'}}]});
  };
  const data = await retrieveSource({source:'act',operation:'read_document',record_id:'a',offset:4,max_field_characters:5},{fetcher});
  assert.equal(data.text,'45678'); assert.equal(data.next_offset,9); assert.equal(data.has_more,true);
});

test('a refused or hidden layout page (401, 403, or 404 over HTTPS) means the saved layout, and the search still runs; other errors stop', async () => {
  process.env.DESARAM_TYPESENSE_URL = 'https://db.example'; process.env.DESARAM_TYPESENSE_SEARCH_KEY = 'test-only-key';
  for (const status of [401, 403, 404]) {
    let searched = false;
    const fetcher = async (url) => {
      // Over HTTPS the firm's web server answers the layout page itself, with an HTML 404 page (O5.8).
      if (url.pathname.endsWith('/acts')) return new Response(status === 404 ? '<html><h1>404 Not Found</h1></html>' : '{"message":"Forbidden"}', { status });
      searched = true;
      return Response.json({ found: 1, hits: [{ document: { id: 'a-1', title: 'Act A', text: 'Operative text' } }] });
    };
    const layout = await retrieveSource({ source: 'act', operation: 'capabilities' }, { fetcher });
    assert.match(layout.schema_origin, /repository schema/, String(status));
    const found = await retrieveSource({ source: 'act', operation: 'find', query: 'companies', page_size: 1 }, { fetcher });
    assert.equal(found.records.length, 1, String(status));
    assert.ok(searched, `the search ran after a ${status}`);
  }
  const down = async (url) => new Response('down', { status: url.pathname.endsWith('/acts') ? 500 : 200 });
  await assert.rejects(retrieveSource({ source: 'act', operation: 'find', query: 'x' }, { fetcher: down }), /Indexed source returned HTTP 500/);
});

test('a full document read sends the file server key only over HTTPS, in its header, and never shows it (O5.9)', async () => {
  const key = 'test-file-server-key-0123456789';
  process.env.DESARAM_TYPESENSE_URL = 'https://db.example'; process.env.DESARAM_TYPESENSE_SEARCH_KEY = 'test-only-key';
  const asked = [];
  let refuse = false;
  const fetcher = async (url, options = {}) => {
    const path = String(url);
    if (path.includes('/doc/')) { asked.push({ url: path, headers: options.headers, redirect: options.redirect }); return new Response(refuse ? 'Forbidden' : '0123456789', { status: refuse ? 403 : 200 }); }
    if (path.endsWith('/acts')) return Response.json({ fields: [{ name: 'text', type: 'string' }, { name: 'markdown_path', type: 'string' }] });
    return Response.json({ hits: [{ document: { id: 'a', markdown_path: 'acts/a b.md' } }] });
  };
  const read = () => retrieveSource({ source: 'act', operation: 'read_document', record_id: 'a' }, { fetcher });
  const settings = ['DESARAM_FILE_SERVER_URL', 'DESARAM_FILE_SERVER_KEY', 'DESARAM_FILE_SERVER_KEY_HEADER'];
  const before = Object.fromEntries(settings.map((name) => [name, process.env[name]]));
  try {
    process.env.DESARAM_FILE_SERVER_URL = 'https://files.example/firm/';
    delete process.env.DESARAM_FILE_SERVER_KEY; delete process.env.DESARAM_FILE_SERVER_KEY_HEADER;
    assert.equal((await read()).text, '0123456789');
    assert.deepEqual(asked.at(-1), { url: 'https://files.example/firm/doc/acts/a%20b.md', headers: {}, redirect: 'error' }, 'without a key, no header, as through a tunnel');

    process.env.DESARAM_FILE_SERVER_KEY = key;
    await read();
    assert.deepEqual(asked.at(-1).headers, { Authorization: `Bearer ${key}` });
    process.env.DESARAM_FILE_SERVER_KEY_HEADER = 'x-file-server-key';
    await read();
    assert.deepEqual(asked.at(-1).headers, { 'x-file-server-key': key }, 'the header the setting names, with the key alone');

    refuse = true;
    const refused = await read().then(() => assert.fail('not refused'), (error) => error);
    assert.equal(refused.message, 'Document source returned HTTP 403');
    refuse = false;

    const sent = asked.length;
    process.env.DESARAM_FILE_SERVER_KEY_HEADER = 'x-key: injected';
    await assert.rejects(read(), /must be a plain header name/);
    process.env.DESARAM_FILE_SERVER_KEY_HEADER = '';
    process.env.DESARAM_FILE_SERVER_URL = 'http://files.example';
    const plain = await read().then(() => assert.fail('not refused'), (error) => error);
    assert.match(plain.message, /must be an https:\/\/ address when DESARAM_FILE_SERVER_KEY is set/);
    assert.equal(asked.length, sent, 'nothing was sent: the key never travels unencrypted');
    assert.ok(![refused.message, plain.message].some((message) => message.includes(key)), 'no error shows the key');
  } finally {
    for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});

