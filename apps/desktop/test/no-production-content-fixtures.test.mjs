import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=path.dirname(fileURLToPath(import.meta.url));
const self=fileURLToPath(import.meta.url);
const roots=[path.join(root,'..','docs'),root];
const textExtensions=new Set(['.md','.json','.mjs','.cjs','.js','.txt','.html','.yml','.yaml']);

// Fixture namespaces that may carry compendium identities: the official system
// packs and synthetic packs used by unit tests. Anything else is a real
// production pack, whose documents belong in private QA, not this public tree.
const allowedNamespaces=['dnd5e','packs','fake','test','x','example-content','alice-homebrew'];
const isFixtureNamespace=(namespace)=>allowedNamespaces.includes(namespace)||namespace.startsWith('user-');

const quoted=`["'\`]`;
const compendiumRef=/Compendium\.([A-Za-z0-9_-]+)\.[^\s"'\`\])}]*/g;
const packLiteral=/(?:packId|pack_id|packName|packageName|pack|package)\s*[:=]\s*["'`]([^"'`]+\.[^"'`]+)["'`]/g;
const packLookup=new RegExp(`packs\\.get\\(\\s*${quoted}([^"'\`]+\\.[^"'\`]+)${quoted}\\s*\\)`,'g');
const entryKey=/(?:entryId|entryIds|entry_id|["']?_id["']?\s*:|["']?id["']?\s*:|getDocument|getEntry)/;
const idLiteral=/["'`]([A-Za-z0-9]{16})["'`]/g;
const namespaceOf=(packId)=>packId.split('.')[0];

const enclosingObject=(text,index)=>{
  let depth=0,start=-1;
  for(let i=index;i>=0;i--){
    const ch=text[i];
    if(ch==='}')depth++;
    else if(ch==='{'){if(depth===0){start=i;break;}depth--;}
  }
  if(start<0)return null;
  depth=0;
  for(let i=start;i<text.length;i++){
    const ch=text[i];
    if(ch==='{')depth++;
    else if(ch==='}'){depth--;if(depth===0)return {start,end:i};}
  }
  return null;
};

export function scanText(text){
  const hits=[];
  const lineOf=(index)=>text.slice(0,index).split('\n').length;
  for(const match of text.matchAll(compendiumRef)){
    if(isFixtureNamespace(match[1]))continue;
    hits.push({line:lineOf(match.index),reason:'Compendium UUID for a non-fixture (production) pack'});
  }
  for(const match of text.matchAll(packLiteral)){
    if(isFixtureNamespace(namespaceOf(match[1])))continue;
    const object=enclosingObject(text,match.index);
    if(!object)continue;
    const body=text.slice(object.start,object.end);
    if(!entryKey.test(body))continue;
    if(![...body.matchAll(idLiteral)].length)continue;
    hits.push({line:lineOf(match.index),reason:'production pack id paired with a document entry id in one object'});
  }
  for(const match of text.matchAll(packLookup)){
    if(isFixtureNamespace(namespaceOf(match[1])))continue;
    const after=text.slice(match.index,match.index+240);
    if(![...after.matchAll(idLiteral)].length)continue;
    hits.push({line:lineOf(match.index),reason:'production pack lookup followed by a document entry id'});
  }
  return hits;
}

function* walk(dir){
  for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
    const full=path.join(dir,entry.name);
    if(entry.isDirectory())yield* walk(full);
    else if(entry.isFile()&&textExtensions.has(path.extname(entry.name))&&full!==self)yield full;
  }
}

test('docs and tests do not reference production compendium documents',()=>{
  const hits=[];
  for(const dir of roots){
    for(const file of walk(dir)){
      for(const hit of scanText(fs.readFileSync(file,'utf8')))hits.push(`${path.relative(root,file)}:${hit.line}: ${hit.reason}`);
    }
  }
  assert.deepEqual(hits,[],`production compendium identities must stay out of public docs/tests (move them to private QA):\n${hits.join('\n')}`);
});

test('split pack/entry references are detected in every ordering',()=>{
  const id='aaaaaaaaaaaaaaaa';
  const pack='vendor-pack.spells';
  const samples=[
    `Compendium.${pack}.Item.${id}`,
    `Compendium.${pack}.${id}`,
    `@UUID[Compendium.${pack}.${id}]{法术}`,
    `items:[{packId:"${pack}", entryId:"${id}"}]`,
    `items:[{entryId:"${id}", packId:"${pack}"}]`,
    `game.packs.get("${pack}").getDocument("${id}")`,
    `{\n  packId: "${pack}",\n  entryId: "${id}"\n}`,
  ];
  for(const sample of samples)assert.ok(scanText(sample).length>0,`not detected: ${sample}`);
});

test('official, synthetic and unrelated pack shapes stay allowed',()=>{
  const id='aaaaaaaaaaaaaaaa';
  const samples=[
    `Compendium.dnd5e.classes.Item.${id}`,
    'Compendium.dnd5e.spells.Item.phbsplBless00000',
    `Compendium.packs.rules.Item.${id}`,
    `Compendium.user-${id}.classes.Item.${id}`,
    `items:[{packId:"dnd5e.spells", entryId:"${id}"}]`,
    `items:[{packId:"user-alice-homebrew.spells", entryId:"${id}"}]`,
    'game.packs.get("dnd5e.monsters").getDocument("aaaaaaaaaaaaaaaa")',
  ];
  for(const sample of samples)assert.deepEqual(scanText(sample),[],`unexpected hit: ${sample}`);
});