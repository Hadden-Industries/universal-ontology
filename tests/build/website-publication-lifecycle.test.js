import { jest } from "@jest/globals";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readdir,
  readFile,
  rm,
  cp,
} from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";

const full = await import("../../scripts/build/fullOntologyAssets.js");
const ownership =
  await import("../../scripts/ontologyQueryPublicationOwnership.js");
const fullStates = [];
const publications = [];
let sealing;
let endFailure;
const end = jest.fn(async (...args) => {
  if (endFailure) throw endFailure;
  return full.endFullOntologyBuild(...args);
});
const complete = jest.fn(async (...args) => {
  if (sealing && !sealing.held) {
    sealing.held = true;
    sealing.entered.resolve();
    await sealing.release.promise;
  }
  return full.completeFullOntologyBuild(...args);
});
const release = jest.fn(ownership.releaseOntologyQueryPublication);
jest.unstable_mockModule("../../scripts/build/fullOntologyAssets.js", () => ({
  ...full,
  endFullOntologyBuild: end,
  completeFullOntologyBuild: complete,
  beginFullOntologyBuild: async (...args) => {
    const state = await full.beginFullOntologyBuild(...args);
    fullStates.push(state);
    return state;
  },
}));
jest.unstable_mockModule(
  "../../scripts/ontologyQueryPublicationOwnership.js",
  () => ({
    ...ownership,
    releaseOntologyQueryPublication: release,
    beginOntologyQueryPublication: async (...args) => {
      const publication = await ownership.beginOntologyQueryPublication(
        ...args,
      );
      publications.push(publication);
      return publication;
    },
  }),
);
const { createWebsiteConfig } =
  await import("../../scripts/build/createWebsiteConfig.js");

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "uo-website-lifecycle-"));
  await mkdir(join(root, "src"));
  await writeFile(
    join(root, "src/ontology.html"),
    "<!doctype html><html><head><title>Fixture</title></head><body>Fixture</body></html>",
  );
  await writeFile(
    join(root, "head.html"),
    '<link rel="icon" href="/icon.svg">',
  );
  for (const [family, imports] of [
    [
      "universal/core",
      '<owl:imports rdf:resource="https://haddenindustries.com/ontology/iso/example/20260714"/>',
    ],
    ["iso/example", ""],
  ]) {
    await mkdir(join(root, "src", family), { recursive: true });
    await writeFile(
      join(root, "src", family, "20260714"),
      `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#"><owl:Ontology rdf:about="https://haddenindustries.com/ontology/${family}/"><owl:versionIRI rdf:resource="https://haddenindustries.com/ontology/${family}/20260714"/>${imports}</owl:Ontology><owl:Class rdf:about="urn:${family}:Entry"/></rdf:RDF>`,
    );
  }
  const settings = {
    command: "build",
    mode: "test",
    repositoryDirectory: root,
    sourceDirectory: join(root, "src"),
    outputDirectory: join(root, "dist"),
    headPartialPath: join(root, "head.html"),
  };
  return { root, settings };
}
async function activeCount(root) {
  return (
    await readdir(join(root, ".sdlc/runtime/ontology-query-publications"))
  ).filter((name) => name.endsWith(".active")).length;
}
async function nativeLifecycleScenario(body) {
  const { root, settings } = await fixture();
  const runner = join(root, "native-scenario.mjs");
  await writeFile(
    runner,
    `
import {createBuilder,createServer} from ${JSON.stringify(import.meta.resolve("vite"))};
import {createWebsiteConfig} from ${JSON.stringify(new URL("../../scripts/build/createWebsiteConfig.js", import.meta.url).href)};
import {writeFile,readFile,readdir} from "node:fs/promises";
import {createHash} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
const settings=${JSON.stringify(settings)};
const config=await createWebsiteConfig(settings);
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const active=async()=>(await readdir(settings.repositoryDirectory+"/.sdlc/runtime/ontology-query-publications")).filter(n=>n.endsWith(".active")).length;
const builderFor=async(watch=false)=>createBuilder({...config,configFile:false,logLevel:"silent",build:{...config.build,...(watch?{watch:{buildDelay:20}}:{})}});
let result;
${body}
await writeFile(${JSON.stringify(join(root, "native-result.json"))},JSON.stringify(result));
`,
  );
  try {
    await promisify(execFile)(process.execPath, [runner], {
      cwd: root,
      timeout: 18000,
      windowsHide: true,
    });
    return JSON.parse(await readFile(join(root, "native-result.json"), "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
// Invoke the native options result and its writer hooks. Product generation,
// files, receipts and custody operations stay real; this avoids passing
// Jest-realm callback objects through Rolldown's NAPI.
function context() {
  const emitted = new Map();
  const resolvedConfig = {};
  return {
    environment: { getTopLevelConfig: () => resolvedConfig, plugins: [] },
    emitted,
    emitFile: (asset) => emitted.set(asset.fileName, asset.source),
  };
}
async function hooks(config, name, ctx, ...args) {
  const selected = name === "options" ? config : (ctx.nativeConfig ?? config);
  const ordered = selected.plugins
    .filter(
      (plugin) =>
        plugin[name] &&
        (plugin.name.startsWith("universal-ontology-") ||
          plugin.name.startsWith("fixture-")),
    )
    .map((plugin, index) => ({
      plugin,
      index,
      order:
        plugin[name].order === "pre"
          ? 0
          : plugin[name].order === "post"
            ? 2
            : 1,
    }))
    .sort((a, b) => a.order - b.order || a.index - b.index);
  for (const { plugin } of ordered) {
    const result = await (plugin[name].handler ?? plugin[name]).call(
      ctx,
      ...args,
    );
    if (name === "options" && result?.plugins)
      ctx.nativeConfig = { ...config, plugins: result.plugins };
  }
}
async function start(config, ctx) {
  // Rolldown resolves options before a build exists; an options refusal never
  // receives that contender's buildEnd or closeBundle callbacks.
  await hooks(config, "options", ctx, { plugins: config.plugins });
  try {
    await hooks(config, "buildStart", ctx);
  } catch (error) {
    await hooks(config, "buildEnd", ctx, error);
    throw error;
  }
}
async function write(config, ctx) {
  await cp(config.root, config.build.outDir, { recursive: true });
  for (const [relative, bytes] of ctx.emitted) {
    const path = join(config.build.outDir, relative);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, bytes);
  }
  await hooks(config, "writeBundle", ctx);
}
async function cleanupOwners() {
  // These are exact handles returned to this fixture. Native owner cleanup,
  // after all test consumers stop, avoids sweeping unknown recovery paths.
  for (const state of fullStates.splice(0)) {
    if (state.lock.fd >= 0) await full.endFullOntologyBuild(state);
  }
  for (const publication of publications.splice(0)) await publication.release();
}
afterEach(async () => {
  sealing?.release.resolve();
  sealing = undefined;
  endFailure = undefined;
  await cleanupOwners();
  complete.mockClear();
  release.mockClear();
  end.mockClear();
});

test("a rejected build reusing the same config cannot release its sibling's custody or error state", async () => {
  const { root, settings } = await fixture();
  const config = await createWebsiteConfig(settings);
  const owner = context();
  try {
    await start(config, owner);
    expect(await activeCount(root)).toBe(1);
    await expect(start(config, context())).rejects.toThrow();
    expect(await activeCount(root)).toBe(1);
    expect(release).not.toHaveBeenCalled();
    await hooks(config, "buildEnd", owner);
    await write(config, owner);
    await hooks(config, "closeBundle", owner);
    expect(await activeCount(root)).toBe(0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release.mock.calls[0][1]).toBeUndefined();
  } finally {
    await cleanupOwners();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test("verified build abort releases only its own custody and retains the original error", async () => {
  const { root, settings } = await fixture();
  const config = await createWebsiteConfig(settings);
  const owner = context();
  const primary = new Error("original module failure");
  try {
    await start(config, owner);
    await hooks(config, "buildEnd", owner, primary);
    await hooks(config, "closeBundle", owner);
    expect(await activeCount(root)).toBe(0);
    expect(fullStates[0].lock.fd).toBe(-1);
    expect(release.mock.calls[0][1]).toBe(primary);
    await hooks(config, "closeBundle", owner);
    expect(release).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
  } finally {
    await cleanupOwners();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test("uncertain full-lock cleanup retains custody and the primary failure through later close", async () => {
  const { root, settings } = await fixture();
  const config = await createWebsiteConfig(settings);
  const owner = context();
  const primary = new Error("original build failure");
  try {
    await start(config, owner);
    endFailure = new Error("full lock cleanup denied");
    await hooks(config, "buildEnd", owner, primary);
    await expect(hooks(config, "closeBundle", owner)).rejects.toMatchObject({
      cause: primary,
    });
    expect(await activeCount(root)).toBe(1);
    expect(fullStates[0].lock.fd).toBeGreaterThanOrEqual(0);
    await expect(hooks(config, "closeBundle", owner)).rejects.toMatchObject({
      cause: primary,
    });
    expect(release).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledTimes(1);
  } finally {
    endFailure = undefined;
    await cleanupOwners();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test("a different report directory cannot enter while the prior writer is still sealing products", async () => {
  const { root, settings } = await fixture();
  sealing = { entered: deferred(), release: deferred(), held: false };
  const firstConfig = await createWebsiteConfig({
    ...settings,
    reportDirectory: join(root, "reports-a"),
  });
  const contender = await createWebsiteConfig({
    ...settings,
    reportDirectory: join(root, "reports-b"),
  });
  const owner = context();
  await start(firstConfig, owner);
  await hooks(firstConfig, "buildEnd", owner);
  await write(firstConfig, owner);
  const successful = hooks(firstConfig, "closeBundle", owner);
  successful.catch(() => {});
  try {
    await Promise.race([
      sealing.entered.promise,
      successful.then(() => {
        throw new Error("Finalization completed before barrier");
      }),
    ]);
    const activeWhileSealing = await activeCount(root);
    const [outcome] = await Promise.allSettled([start(contender, context())]);
    expect(outcome.status).toBe("rejected");
    expect(activeWhileSealing).toBe(1);
    expect(fullStates).toHaveLength(1);
    sealing.release.resolve();
    await successful;
    expect(await activeCount(root)).toBe(0);
  } finally {
    sealing.release.resolve();
    await successful.catch(() => {});
    await cleanupOwners();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test("a late close failure retains custody when the verified product finalizer never runs", async () => {
  const { root, settings } = await fixture();
  const config = await createWebsiteConfig(settings);
  const owner = context();
  config.plugins.push({
    name: "fixture-failing-close-observer",
    closeBundle: {
      order: "pre",
      sequential: true,
      handler() {
        throw new Error("original late observer failure");
      },
    },
  });
  try {
    await start(config, owner);
    await hooks(config, "buildEnd", owner);
    await write(config, owner);
    await expect(hooks(config, "closeBundle", owner)).rejects.toThrow(
      "original late observer failure",
    );
    expect(complete).not.toHaveBeenCalled();
    expect(await activeCount(root)).toBe(1);
    expect(fullStates[0].lock.fd).toBeGreaterThanOrEqual(0);
  } finally {
    await cleanupOwners();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test("the real Vite child retains this invocation's receipt in HTML and releases only after sealing", async () => {
  const { root, settings } = await fixture();
  const runner = join(root, "run-build.mjs");
  await writeFile(
    runner,
    `import {build} from ${JSON.stringify(import.meta.resolve("vite"))};\n` +
      `import {createWebsiteConfig} from ${JSON.stringify(new URL("../../scripts/build/createWebsiteConfig.js", import.meta.url).href)};\n` +
      `const config = await createWebsiteConfig(${JSON.stringify(settings)});\n` +
      'await build({...config,configFile:false,logLevel:"silent"});\n',
  );
  try {
    await promisify(execFile)(process.execPath, [runner], {
      cwd: root,
      timeout: 20000,
      windowsHide: true,
    });
    const html = await readFile(join(root, "dist/ontology.html"), "utf8");
    const bindings = JSON.parse(
      html.match(
        /<script id="ontology-xmi-exports" type="application\/json">\s*([^<]+)<\/script>/u,
      )[1],
    );
    expect(bindings.exports).toEqual([
      expect.objectContaining({
        source: "/ontology/universal/core/20260714",
        href: "/ontology/universal/core/20260714-full.xmi",
      }),
    ]);
    expect(await activeCount(root)).toBe(0);
    const receipt = JSON.parse(
      await readFile(
        join(root, ".sdlc/runtime/policy-reports/full-ontology-build.json"),
        "utf8",
      ),
    );
    expect(receipt.outputs).toHaveLength(4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 25000);

test("the actual same builder/environment refuses a contending writer without disturbing its sibling", async () => {
  const { root, settings } = await fixture();
  const runner = join(root, "overlap-build.mjs");
  await writeFile(
    runner,
    `import {createBuilder} from ${JSON.stringify(import.meta.resolve("vite"))};\n` +
      `import {createWebsiteConfig} from ${JSON.stringify(new URL("../../scripts/build/createWebsiteConfig.js", import.meta.url).href)};\n` +
      'import {readFile,readdir,writeFile} from "node:fs/promises";\n' +
      `const settings=${JSON.stringify(settings)};\n` +
      `const resultPath=${JSON.stringify(join(root, "overlap-result.json"))};\n` +
      `
const config=await createWebsiteConfig(settings);
let entered, unblock;
const ready=new Promise(resolve=>{entered=resolve;});
const gate=new Promise(resolve=>{unblock=resolve;});
const trace={options:0,buildStarts:0,buildEnds:0,buildEndErrors:0,closes:0};
const environments=new Set();
config.plugins.push({name:"fixture-native-overlap-probe",
  options(){trace.options++;environments.add(this.environment);},
  buildStart:{order:"post",sequential:true,async handler(){trace.buildStarts++;if(trace.buildStarts===1){entered();await gate;}}},
  buildEnd(error){trace.buildEnds++;if(error)trace.buildEndErrors++;},
  closeBundle(){trace.closes++;}
});
const builder=await createBuilder({...config,configFile:false,logLevel:"silent"});
const first=builder.build(builder.environments.client);
first.catch(()=>{});
await Promise.race([ready,first.then(()=>{throw Error("writer finished before barrier");})]);
let second;
try { [second]=await Promise.allSettled([builder.build(builder.environments.client)]); }
finally { unblock(); }
const [owner]=await Promise.allSettled([first]);
const initialTrace={...trace};
const [retryAfterClose]=await Promise.allSettled([builder.build(builder.environments.client)]);
let receipt;
try{receipt=JSON.parse(await readFile(settings.repositoryDirectory+"/.sdlc/runtime/policy-reports/full-ontology-build.json","utf8"));}
catch(error){if(error.code!=="ENOENT")throw error;}
const controls=await readdir(settings.repositoryDirectory+"/.sdlc/runtime/ontology-query-publications");
const reports=await readdir(settings.repositoryDirectory+"/.sdlc/runtime/policy-reports");
const html=await readFile(settings.outputDirectory+"/ontology.html","utf8");
const bindings=JSON.parse(html.match(/<script id="ontology-xmi-exports" type="application\\/json">\\s*([^<]+)<\\/script>/u)[1]);
await writeFile(resultPath,JSON.stringify({ownerStatus:owner.status,contenderStatus:second.status,retryAfterClose:retryAfterClose.status,
 contenderMessage:second.reason?.message,environmentCount:environments.size,trace:initialTrace,
 receiptOutputs:receipt?.outputs.length,active:controls.filter(name=>name.endsWith(".active")).length,
 fullLocks:reports.filter(name=>name.endsWith(".lock")).length,xmiExports:bindings.exports.length}));
`,
  );
  try {
    await promisify(execFile)(process.execPath, [runner], {
      cwd: root,
      timeout: 25000,
      windowsHide: true,
    });
    const result = JSON.parse(
      await readFile(join(root, "overlap-result.json"), "utf8"),
    );
    expect(result.ownerStatus).toBe("fulfilled");
    expect(result.contenderStatus).toBe("rejected");
    expect(result.retryAfterClose).toBe("fulfilled");
    expect(result.environmentCount).toBe(1);
    expect(result.trace.options).toBe(2);
    expect(result.trace.buildStarts).toBe(1);
    expect(result.receiptOutputs).toBe(4);
    expect(result.xmiExports).toBe(1);
    expect(result.active).toBe(0);
    expect(result.fullLocks).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test("an ordinary failure's two native closes retain exclusive ownership until the terminal callback", async () => {
  const result = await nativeLifecycleScenario(`
const firstClose=deferred(),releaseFirst=deferred(),lateClose=deferred();
let starts=0,closes=0;
config.plugins.push({name:"fixture-double-close",
buildStart:{order:"post",sequential:true,handler(){if(++starts===1)throw Error("original first build failure");}},
closeBundle:{order:"post",sequential:true,async handler(){closes++;if(closes===1){firstClose.resolve();await releaseFirst.promise;}else if(closes===2)lateClose.resolve();}}});
const builder=await builderFor();
const first=builder.build(builder.environments.client);first.catch(()=>{});
await firstClose.promise;
const before=await active();
const [contender]=await Promise.allSettled([builder.build(builder.environments.client)]);
const after=await active();releaseFirst.resolve();await lateClose.promise;
const [owner]=await Promise.allSettled([first]);
const [retry]=await Promise.allSettled([builder.build(builder.environments.client)]);
let receipt;try{receipt=JSON.parse(await readFile(settings.repositoryDirectory+"/.sdlc/runtime/policy-reports/full-ontology-build.json","utf8"));}catch(error){if(error.code!=="ENOENT")throw error;}
result={before,after,owner:owner.status,message:owner.reason?.message,contender:contender.status,retry:retry.status,retryMessage:retry.reason?.message,outputs:receipt?.outputs.length,active:await active(),closes};
`);
  expect(result).toMatchObject({
    before: 1,
    after: 1,
    owner: "rejected",
    contender: "rejected",
    retry: "fulfilled",
    outputs: 4,
    active: 0,
  });
  expect(result.message).toContain("original first build failure");
}, 22000);

test.each(["build", "environment"])(
  "native Vite refuses %s publication watch before lifecycle or output changes",
  async (selection) => {
    const result = await nativeLifecycleScenario(`
const seed=await builderFor();await seed.build(seed.environments.client);
const inventory=async(root)=>{const files={};async function visit(directory){for(const entry of await readdir(directory,{withFileTypes:true})){const path=directory+"/"+entry.name;if(entry.isDirectory())await visit(path);else files[path.slice(root.length+1)]=createHash("sha256").update(await readFile(path)).digest("hex");}}await visit(root);return files;};
const before=await inventory(settings.outputDirectory),receiptPath=settings.repositoryDirectory+"/.sdlc/runtime/policy-reports/full-ontology-build.json",receipt=await readFile(receiptPath,"utf8");
let options=0,starts=0,refused=false,message,watcher;const settled=deferred();
const unhandled=[];process.on("unhandledRejection",error=>unhandled.push(error.message));
config.plugins.push({name:"fixture-watch-refusal-observer",options(){options++;},buildStart(){starts++;},closeBundle:{order:"post",sequential:true,handler(){settled.resolve();}}});
const request={...config,configFile:false,logLevel:"silent",${selection === "build" ? "build:{...config.build,watch:{}}" : "environments:{client:{build:{watch:{}}}}"}};
try{const builder=await createBuilder(request);watcher=await builder.build(builder.environments.client);watcher.on("event",event=>{if(event.code==="ERROR")settled.resolve();});await settled.promise;}catch(error){refused=true;message=error.message;}finally{if(watcher)await watcher.close();}
await new Promise(r=>setImmediate(r));
const after=await inventory(settings.outputDirectory),locks=(await readdir(settings.repositoryDirectory+"/.sdlc/runtime/policy-reports")).filter(name=>name.endsWith(".lock")).length;
result={refused,message,options,starts,unhandled,outputUnchanged:isDeepStrictEqual(before,after),receiptUnchanged:receipt===await readFile(receiptPath,"utf8"),active:await active(),locks};
`);
    expect(result).toMatchObject({
      refused: true,
      options: 0,
      starts: 0,
      unhandled: [],
      outputUnchanged: true,
      receiptUnchanged: true,
      active: 0,
      locks: 0,
    });
    expect(result.message).toMatch(/one-shot|watch/iu);
  },
  22000,
);

test("six real Terser chunks survive same-environment contention without shared worker teardown", async () => {
  const result = await nativeLifecycleScenario(`
const imports=[];
for(let i=0;i<5;i++){imports.push('import("./chunk-'+i+'.js")');await writeFile(settings.sourceDirectory+"/chunk-"+i+".js",'export function calculate(value){const table=['+Array.from({length:8000},(_,n)=>n+i).join(',')+'];return table.map(item=>item+value).reduce((a,b)=>a+b,0);}');}
await writeFile(settings.sourceDirectory+"/main.js",'Promise.all(['+imports.join(',')+']).then(modules=>{window.minifierFixture=modules.map(m=>m.calculate(2));});');
await writeFile(settings.sourceDirectory+"/ontology.html",'<!doctype html><html><head><title>Minifier</title></head><body><script type="module" src="./main.js"></script></body></html>');
const entered=deferred(),release=deferred();let renderCalls=0,closes=0,workers;
config.plugins.push({name:"fixture-real-terser-observer",configResolved(resolved){
const terser=resolved.plugins.find(plugin=>plugin.name==="vite:terser");
if(!terser)throw Error("Expected the production Terser plugin");
workers=resolved.environments.client.build.terserOptions.maxWorkers;
const render=terser.renderChunk.handler??terser.renderChunk,close=terser.closeBundle.handler??terser.closeBundle;
terser.renderChunk=async function(...args){const result=render.call(this,...args);result.catch(()=>{});if(++renderCalls===6)entered.resolve();await release.promise;return result;};
terser.closeBundle=async function(...args){closes++;return close.call(this,...args);};
}});
const builder=await createBuilder({...config,configFile:false,logLevel:"silent",build:{...config.build,minify:"terser",terserOptions:{...config.build.terserOptions,maxWorkers:1}}});
const first=builder.build(builder.environments.client);first.catch(()=>{});
await Promise.race([entered.promise,first.then(()=>{throw Error("Incumbent completed before the six-chunk gate");},error=>{throw error;})]);
const [contender]=await Promise.allSettled([builder.build(builder.environments.client)]);
const closesDuringIncumbent=closes;release.resolve();const [owner]=await Promise.allSettled([first]);
let retry;if(owner.status==="fulfilled")[retry]=await Promise.allSettled([builder.build(builder.environments.client)]);
let receipt;try{receipt=JSON.parse(await readFile(settings.repositoryDirectory+"/.sdlc/runtime/policy-reports/full-ontology-build.json","utf8"));}catch(error){if(error.code!=="ENOENT")throw error;}
const js=(await readdir(settings.outputDirectory)).filter(name=>name.endsWith(".js"));
result={owner:owner.status,ownerMessage:owner.reason?.message,contender:contender.status,contenderMessage:contender.reason?.message,retry:retry?.status,closesDuringIncumbent,workers,chunks:js.length,renderCalls,outputs:receipt?.outputs.length,active:await active()};
`);
  expect(result).toMatchObject({
    owner: "fulfilled",
    contender: "rejected",
    retry: "fulfilled",
    closesDuringIncumbent: 0,
    workers: 1,
    chunks: 6,
    outputs: 4,
    active: 0,
  });
}, 22000);

test("the actual development server serves HTML and native HMR without publication custody", async () => {
  const result = await nativeLifecycleScenario(`
const modulePath=settings.sourceDirectory+"/hmr.js";
await writeFile(modulePath,'export const value=1;if(import.meta.hot)import.meta.hot.accept();');
await writeFile(settings.sourceDirectory+"/ontology.html",'<!doctype html><html><head><title>Development</title></head><body><script type="module" src="./hmr.js"></script></body></html>');
const dev=await createWebsiteConfig({...settings,command:"serve"});
const server=await createServer({...dev,configFile:false,logLevel:"silent",server:{host:"127.0.0.1",port:0,strictPort:true}});
let socket,update,response,html;
try{
 await server.listen();const port=server.httpServer.address().port;
 response=await fetch('http://127.0.0.1:'+port+'/ontology/ontology.html');html=await response.text();
 await fetch('http://127.0.0.1:'+port+'/ontology/hmr.js');
 socket=new WebSocket('ws://127.0.0.1:'+port+'/ontology/?token='+server.config.webSocketToken,'vite-hmr');
 update=await new Promise((resolve,reject)=>{socket.addEventListener("error",()=>reject(Error("HMR socket failed")));socket.addEventListener("message",event=>{const message=JSON.parse(event.data);if(message.type==="connected")writeFile(modulePath,'export const value=2;if(import.meta.hot)import.meta.hot.accept();').catch(reject);if(message.type==="update")resolve(message);});});
}finally{socket?.close();await server.close();}
let custody=false;try{await readdir(settings.repositoryDirectory+"/.sdlc");custody=true;}catch(error){if(error.code!=="ENOENT")throw error;}
result={status:response.status,clientInjected:html.includes('/@vite/client'),updateType:update.type,updatedPaths:update.updates.map(item=>item.path),custody};
`);
  expect(result).toMatchObject({
    status: 200,
    clientInjected: true,
    updateType: "update",
    custody: false,
  });
  expect(result.updatedPaths.some((path) => path.endsWith("/hmr.js"))).toBe(
    true,
  );
}, 22000);

test("interrupted native options leaves no custody and a fresh builder can recover", async () => {
  const { root, settings } = await fixture();
  const runner = join(root, "interrupted-options.mjs");
  await writeFile(
    runner,
    `import {createBuilder} from ${JSON.stringify(import.meta.resolve("vite"))};\n` +
      `import {createWebsiteConfig} from ${JSON.stringify(new URL("../../scripts/build/createWebsiteConfig.js", import.meta.url).href)};\n` +
      'import {access,writeFile} from "node:fs/promises";\n' +
      `const settings=${JSON.stringify(settings)};\n` +
      `const resultPath=${JSON.stringify(join(root, "options-result.json"))};\n` +
      `
const config=await createWebsiteConfig(settings);
let reject=true;
config.plugins.push({name:"fixture-options-interruption",options:{order:"post",handler(){if(reject){reject=false;throw Error("original prebuild options failure");}}}});
const builder=await createBuilder({...config,configFile:false,logLevel:"silent"});
const [first]=await Promise.allSettled([builder.build(builder.environments.client)]);
let durable=false;
try{await access(settings.repositoryDirectory+"/.sdlc");durable=true;}catch(error){if(error.code!=="ENOENT")throw error;}
const [retry]=await Promise.allSettled([builder.build(builder.environments.client)]);
const fresh=await createBuilder({...config,configFile:false,logLevel:"silent"});
const [recovered]=await Promise.allSettled([fresh.build(fresh.environments.client)]);
await writeFile(resultPath,JSON.stringify({first:first.status,firstMessage:first.reason?.message,durableBeforeRetry:durable,retry:retry.status,retryMessage:retry.reason?.message,recovered:recovered.status}));
`,
  );
  try {
    await promisify(execFile)(process.execPath, [runner], {
      cwd: root,
      timeout: 25000,
      windowsHide: true,
    });
    const result = JSON.parse(
      await readFile(join(root, "options-result.json"), "utf8"),
    );
    expect(result.first).toBe("rejected");
    expect(result.firstMessage).toContain("original prebuild options failure");
    expect(result.durableBeforeRetry).toBe(false);
    expect(result.retry).toBe("rejected");
    expect(result.retryMessage).toMatch(
      /reserved|unfinished|ownership|invocation|terminal close/iu,
    );
    expect(result.recovered).toBe("fulfilled");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
