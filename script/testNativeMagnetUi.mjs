import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createServer } from 'node:net';

const temp = await mkdtemp(join(tmpdir(), 'llc-native-magnet-'));
const ffmpeg = resolve('ffmpeg/win32-x64/lib/ffmpeg.exe');
const exe = resolve('dist/win-unpacked/LosslessCut.exe');
const media = join(temp, 'magnet.mp4');
let app;
let socket;
let request = 0;
const pending = new Map();
const consoleErrors = [];
async function until(fn, description, ms = 60000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = String(e); }
    await sleep(200);
  }
  throw new Error(description + ': ' + JSON.stringify(last));
}
async function rpc(method, params = {}) {
  const id = ++request;
  return new Promise((ok, fail) => {
    const timeout = setTimeout(() => { pending.delete(id); fail(new Error('CDP timeout: ' + method)); }, 15000);
    pending.set(id, (message) => { clearTimeout(timeout); if (message.error) fail(new Error(JSON.stringify(message.error))); else ok(message.result); });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await rpc('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
const el = (id) => 'document.querySelector('+JSON.stringify('[data-testid="'+id+'"]')+')';
const value = async (id) => evaluate(el(id)+'?.value');
const seconds = (v) => String(v).split(':').reduce((n, p) => n * 60 + Number(p.replace(',', '.')), 0);
async function expectTime(id, expected) {
  await until(async () => Math.abs(seconds(await value(id)) - expected) < .002, id + ' expected ' + expected);
  console.log(id, await value(id));
}
async function click(id) {
  const pos = await evaluate('(()=>{const r='+el(id)+'.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
  await rpc('Input.dispatchMouseEvent', {type:'mousePressed', ...pos, button:'left', buttons:1, clickCount:1});
  await rpc('Input.dispatchMouseEvent', {type:'mouseReleased', ...pos, button:'left', buttons:0, clickCount:1});
}
async function drag(from, to) {
  const r = await evaluate('(()=>{const r='+el('segment-timeline')+'.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}})()');
  const at = (t) => ({x:r.x+r.width*t/8, y:r.y+r.height/2});
  const a=at(from), b=at(to);
  await rpc('Input.dispatchMouseEvent',{type:'mouseMoved',...a,button:'none',buttons:0});
  await rpc('Input.dispatchMouseEvent',{type:'mousePressed',...a,button:'left',buttons:1,clickCount:1});
  for(let i=1;i<=5;i++){ await rpc('Input.dispatchMouseEvent',{type:'mouseMoved',x:a.x+(b.x-a.x)*i/5,y:b.y,button:'left',buttons:1}); await sleep(100); }
  await rpc('Input.dispatchMouseEvent',{type:'mouseReleased',...b,button:'left',buttons:0,clickCount:1});
}
async function typeTime(id, text) {
  // Native input setter + bubbling input event exercises the React onChange and form commit.
  await evaluate('(()=>{const e='+el(id)+';e.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(e,'+JSON.stringify(text)+');e.dispatchEvent(new Event("input",{bubbles:true}));})()');
  await sleep(100);
  await rpc('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});
  await rpc('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});
}
try {
  execFileSync(ffmpeg,['-hide_banner','-v','error','-f','lavfi','-i','testsrc2=size=128x72:rate=25:duration=8','-c:v','libx264','-preset','ultrafast','-g','50','-keyint_min','50','-sc_threshold','0','-pix_fmt','yuv420p','-an',media],{stdio:'inherit'});
  const server=createServer(); await new Promise(ok=>server.listen(0,'127.0.0.1',ok)); const port=server.address().port; await new Promise(ok=>server.close(ok));
  const config=join(temp,'config'); await mkdir(config);
  await writeFile(join(config,'config.json'),JSON.stringify({version:2,language:'en',preserveCfr:false,cfrSnap:false,enableSmartCut:false,keyframeCut:true,keyframesEnabled:true,simpleMode:false,autoSaveProjectFile:false,enableUpdateCheck:false,enableAskForFileOpenAction:false,reducedMotion:'always',hideNotifications:'all',windowBounds:{x:0,y:0,width:1200,height:800,isMaximized:false}}));
  app=spawn(exe,['--remote-debugging-port='+port,'--disable-networking','--config-dir',config,media],{stdio:'ignore',windowsHide:false});
  const page=await until(async()=>{const res=await fetch('http://127.0.0.1:'+port+'/json/list');const pages=await res.json();return pages.find(p=>p.type==='page' && p.url.includes('index.html'));},'Electron renderer');
  socket=new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok,fail)=>{socket.addEventListener('open',ok,{once:true});socket.addEventListener('error',fail,{once:true});});
  socket.addEventListener('message',e=>{const message=JSON.parse(e.data);if(message.id){const fn=pending.get(message.id);pending.delete(message.id);fn?.(message);}else if(message.method==='Runtime.exceptionThrown')consoleErrors.push(message.params.exceptionDetails);});
  await rpc('Runtime.enable');
  await until(()=>evaluate(el('magnet')+' && !'+el('magnet')+'.disabled && '+el('cut-end')+'?.value'), 'Video loaded');
  await expectTime('cut-end',8);
  assert.equal(await evaluate(el('cfr-toggle')+'.getAttribute("aria-pressed")'),'false');
  await click('magnet');
  await until(()=>evaluate(el('magnet')+'.dataset.snapStatus === "ready"'), 'Native keyframe cache ready');
  assert.equal(await evaluate(el('magnet')+'.dataset.snapMode'),'keyframe');
  assert.equal(Number(await evaluate(el('magnet')+'.dataset.snapCount')),4);
  await typeTime('cut-start','00:00:01.300');
  await expectTime('cut-start',2);
  await typeTime('cut-end','00:00:05.300');
  await expectTime('cut-end',6);
  await drag(2,3.3);
  await expectTime('cut-start',4);
  await drag(6,7.3);
  await expectTime('cut-end',6);
  assert.equal(await evaluate(el('magnet')+'.dataset.snapStatus'),'ready');
  await click('magnet');
  await typeTime('cut-start','00:00:01.300');
  await expectTime('cut-start',1.3);
  console.log('Native magnet GUI passed: typed and dragged endpoints, magnet off.');
} finally {
  if(consoleErrors.length) console.log('Renderer exceptions:',JSON.stringify(consoleErrors));
  socket?.close();
  if(app && app.exitCode==null){ app.kill(); await sleep(1000); }
  await rm(temp,{recursive:true,force:true}).catch(()=>{});
}
