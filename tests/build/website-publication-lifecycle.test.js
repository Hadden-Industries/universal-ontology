import {
  mkdtemp,
  mkdir,
  writeFile,
  readdir,
  readFile,
  rm,
} from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

// Invoke the maintained publication owner in a native child. Optional loader
// controls wrap only genuine Vite construction or one native lock deletion.
async function nativeLifecycleScenario(
  body,
  {
    observeVite = false,
    denyCleanup = false,
    observeReads = false,
    observeSealing = false,
  } = {},
) {
  const { root, settings } = await fixture();
  const control = join(root, "control.mjs");
  const shim = join(root, "vite-boundary.mjs");
  const fsShim = join(root, "filesystem-boundary.mjs");
  await writeFile(control, "export const state={createCalls:0,buildCalls:0};");
  const controlUrl = pathToFileURL(control).href;
  const shimUrl = pathToFileURL(shim).href;
  const fsShimUrl = pathToFileURL(fsShim).href;
  await writeFile(
    shim,
    `
export * from ${JSON.stringify(import.meta.resolve("vite"))};
import {createBuilder as actual} from ${JSON.stringify(import.meta.resolve("vite"))};
import {state} from ${JSON.stringify(controlUrl)};
export async function createBuilder(...args){
 state.createCalls++;await state.beforeCreate?.();
 const builder=await actual(...args);await state.created?.(builder);
 const build=builder.build;builder.build=function(...values){state.buildCalls++;return build.apply(this,values);};
 return builder;
}
`,
  );
  await writeFile(
    fsShim,
    `
export * from "node:fs/promises";
export {default} from "node:fs/promises";
import {rm as actual} from "node:fs/promises";
import {readFile as actualRead} from "node:fs/promises";
import {rename as actualRename} from "node:fs/promises";
import {writeFile as actualWrite} from "node:fs/promises";
import {open as actualOpen} from "node:fs/promises";
import {state} from ${JSON.stringify(controlUrl)};
export async function rm(path,...args){if(state.denyCleanup&&String(path).includes("full-build-")&&String(path).endsWith(".lock")){state.denials=(state.denials??0)+1;throw state.cleanupError;}return actual(path,...args);}
export async function readFile(path,...args){await state.beforeRead?.(path);return actualRead(path,...args);}
export async function rename(from,to){await state.beforeRename?.(from,to);return actualRename(from,to);}
export async function writeFile(path,...args){await state.beforeWrite?.(path);return actualWrite(path,...args);}
export async function open(path,...args){const handle=await actualOpen(path,...args);if(state.captureActiveHandles&&String(path).endsWith(".active"))(state.activeHandles??=[]).push(handle);return handle;}
`,
  );
  const runner = join(root, "native-scenario.mjs");
  await writeFile(
    runner,
    `
import {registerHooks} from "node:module";
import {writeFile,readFile,readdir} from "node:fs/promises";
import {createHash} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import {state} from ${JSON.stringify(controlUrl)};
registerHooks({resolve(specifier,context,next){
 if(${observeVite}&&specifier==="vite")return {url:${JSON.stringify(shimUrl)},shortCircuit:true};
 if(${denyCleanup || observeReads || observeSealing}&&specifier==="node:fs/promises"&&context.parentURL!==${JSON.stringify(fsShimUrl)})return {url:${JSON.stringify(fsShimUrl)},shortCircuit:true};
 return next(specifier,context);
}});
const {buildWebsite,createWebsiteDevelopmentConfig}=await import(${JSON.stringify(new URL("../../scripts/build/createWebsiteConfig.js", import.meta.url).href)});
const {createFullVersions}=await import(${JSON.stringify(new URL("../../scripts/createFullVersions.js", import.meta.url).href)});
const {build,createServer}=await import(${JSON.stringify(import.meta.resolve("vite"))});
const {command,...settings}=${JSON.stringify(settings)};
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const names=async path=>{try{return await readdir(path);}catch(error){if(error.code!=="ENOENT")throw error;return [];}};
const custody=async()=>({active:(await names(settings.repositoryDirectory+"/.sdlc/runtime/ontology-query-publications")).filter(n=>n.endsWith(".active")).length,locks:(await names(settings.reportDirectory??settings.repositoryDirectory+"/.sdlc/runtime/policy-reports")).filter(n=>n.endsWith(".lock")).length});
const receiptPath=()=> (settings.reportDirectory??settings.repositoryDirectory+"/.sdlc/runtime/policy-reports")+"/full-ontology-build.json";
const receipt=async()=>JSON.parse(await readFile(receiptPath(),"utf8"));
const inventory=async root=>{const files={};async function visit(directory){for(const entry of await readdir(directory,{withFileTypes:true})){const path=directory+"/"+entry.name;if(entry.isDirectory())await visit(path);else files[path.slice(root.length+1)]=createHash("sha256").update(await readFile(path)).digest("hex");}}await visit(root);return files;};
let result;
${body}
await writeFile(${JSON.stringify(join(root, "native-result.json"))},JSON.stringify(result));
`,
  );
  try {
    await promisify(execFile)(process.execPath, [runner], {
      cwd: root,
      timeout: 22000,
      windowsHide: true,
    });
    return JSON.parse(await readFile(join(root, "native-result.json"), "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("managed fresh builds seal actual products and HTML bindings at independent custom roots", async () => {
  const result = await nativeLifecycleScenario(`
settings.reportDirectory=settings.repositoryDirectory+"/custom-reports";
await buildWebsite(settings);const first=await receipt();
await buildWebsite(settings);const second=await receipt();
const html=await readFile(settings.outputDirectory+"/ontology.html","utf8");
const bindings=JSON.parse(html.match(/<script id="ontology-xmi-exports" type="application\\/json">\\s*([^<]+)<\\/script>/u)[1]);
result={first:first.outputs.length,second:second.outputs.length,exports:bindings.exports,intermediates:(await names(settings.outputDirectory)).filter(n=>n.startsWith(".uo-xmi-bindings-")),...await custody()};
`);
  expect(result).toMatchObject({
    first: 4,
    second: 4,
    intermediates: [],
    active: 0,
    locks: 0,
  });
  expect(result.exports).toEqual([
    expect.objectContaining({
      source: "/ontology/universal/core/20260714",
      href: "/ontology/universal/core/20260714-full.xmi",
    }),
  ]);
}, 26000);

test("a real standalone full producer blocks website preparation before any competing source read", async () => {
  const result = await nativeLifecycleScenario(
    `
await buildWebsite(settings);const previous=await readFile(receiptPath(),"utf8");
const entered=deferred(),release=deferred();let sourceReads=0;
state.beforeRead=async path=>{if(String(path).startsWith(settings.sourceDirectory)){sourceReads++;if(sourceReads===1){entered.resolve();await release.promise;}}};
const standalone=createFullVersions(settings);standalone.catch(()=>{});
await Promise.race([entered.promise,standalone.then(()=>{throw Error("Standalone owner missed preparation gate");},error=>{throw error;})]);
let message,receiptWhileHeld;try{await buildWebsite(settings);}catch(error){message=error.message;}
const competingSourceReads=sourceReads-1;
try{receiptWhileHeld=await readFile(receiptPath(),"utf8");}catch(error){if(error.code!=="ENOENT")throw error;}
const held=await custody();release.resolve();await standalone;state.beforeRead=undefined;await buildWebsite(settings);
result={message,competingSourceReads,receiptPreserved:receiptWhileHeld===previous,held,outputs:(await receipt()).outputs.length,...await custody()};
`,
    { observeReads: true },
  );
  expect(result).toMatchObject({
    competingSourceReads: 0,
    receiptPreserved: true,
    held: { active: 1, locks: 2 },
    outputs: 4,
    active: 0,
    locks: 0,
  });
  expect(result.message).toMatch(/lock|ownership|receipt/iu);
}, 26000);

test.each(["website", "standalone"])(
  "a held %s producer excludes the other producer across report directories but permits disjoint output",
  async (ownerKind) => {
    const result = await nativeLifecycleScenario(
      `
settings.reportDirectory=settings.repositoryDirectory+"/reports-owner";
await buildWebsite(settings);const previous=await readFile(receiptPath(),"utf8"),before=await inventory(settings.outputDirectory);
const entered=deferred(),release=deferred();let sourceReads=0,outputWrites=0;
state.beforeRead=async path=>{if(String(path).startsWith(settings.sourceDirectory)){sourceReads++;if(sourceReads===1){entered.resolve();await release.promise;}}};
state.beforeWrite=path=>{if(String(path).startsWith(settings.outputDirectory))outputWrites++;};
const standalone=options=>createFullVersions({...options,repositoryDirectory:""});
const ownerFn=${JSON.stringify(ownerKind)}==="website"?buildWebsite:standalone,otherFn=${JSON.stringify(ownerKind)}==="website"?standalone:buildWebsite;
const owner=ownerFn(settings);owner.catch(()=>{});
await Promise.race([entered.promise,owner.then(()=>{throw Error("Owner missed native source/pre-write gate");},error=>{throw error;})]);
const tokenRoot=settings.repositoryDirectory+"/.sdlc/runtime/ontology-query-publications";
const tokens=async()=>Object.fromEntries(await Promise.all((await names(tokenRoot)).filter(n=>n.endsWith(".active")).map(async name=>[name,await readFile(tokenRoot+"/"+name,"utf8")])));
const tokenBefore=await tokens(),nativeBuildsBefore=state.buildCalls;
const competingSettings={...settings,reportDirectory:settings.repositoryDirectory+"/reports-contender"};
let contender,held,sourceReadsDuringRejection,outputWritesDuringRejection,nativeBuildsDuringRejection,stableOutput,stableReceipt,stableToken,disjointOutputs;
try{
 [contender]=await Promise.allSettled([otherFn(competingSettings)]);
 sourceReadsDuringRejection=sourceReads-1;outputWritesDuringRejection=outputWrites;nativeBuildsDuringRejection=state.buildCalls-nativeBuildsBefore;
 stableOutput=isDeepStrictEqual(before,await inventory(settings.outputDirectory));stableReceipt=previous===await readFile(receiptPath(),"utf8");stableToken=isDeepStrictEqual(tokenBefore,await tokens());
 const separate={...settings,outputDirectory:settings.repositoryDirectory+"/separate-output",reportDirectory:settings.repositoryDirectory+"/separate-reports"};
 await otherFn(separate);disjointOutputs=JSON.parse(await readFile(separate.reportDirectory+"/full-ontology-build.json","utf8")).outputs.length;
 held=await custody();stableToken&&=isDeepStrictEqual(tokenBefore,await tokens());
}finally{release.resolve();}
await owner;state.beforeRead=undefined;state.beforeWrite=undefined;
const ownerOutputs=(await receipt()).outputs.length;await otherFn(competingSettings);
const retryOutputs=JSON.parse(await readFile(competingSettings.reportDirectory+"/full-ontology-build.json","utf8")).outputs.length;
result={contender:contender.status,contenderMessage:contender.reason?.message,sourceReadsDuringRejection,outputWritesDuringRejection,nativeBuildsDuringRejection,stableOutput,stableReceipt,stableToken,owningTokens:Object.keys(tokenBefore).length,held,disjointOutputs,ownerOutputs,retryOutputs,otherLocks:(await names(competingSettings.reportDirectory)).filter(n=>n.endsWith(".lock")).length,disjointLocks:(await names(settings.repositoryDirectory+"/separate-reports")).filter(n=>n.endsWith(".lock")).length,...await custody()};
`,
      { observeReads: true, observeVite: true },
    );
    expect(result).toMatchObject({
      contender: "rejected",
      contenderMessage: expect.stringContaining(
        "Publication output already has an active writer",
      ),
      sourceReadsDuringRejection: 0,
      outputWritesDuringRejection: 0,
      nativeBuildsDuringRejection: 0,
      stableOutput: true,
      stableReceipt: true,
      stableToken: true,
      owningTokens: 1,
      held: { active: 1, locks: 2 },
      disjointOutputs: 4,
      ownerOutputs: 4,
      retryOutputs: 4,
      otherLocks: 0,
      disjointLocks: 0,
      active: 0,
      locks: 0,
    });
  },
  26000,
);

test.each(["website", "standalone"])(
  "a natural %s preparation rejection preserves the prior receipt bytes and allows a fresh retry",
  async (producerKind) => {
    const result = await nativeLifecycleScenario(`
const produce=${JSON.stringify(producerKind)}==="website"?buildWebsite:createFullVersions;
await produce(settings);const previous=await readFile(receiptPath(),"utf8");
const source=settings.sourceDirectory+"/universal/core/20260714",original=await readFile(source,"utf8");
await writeFile(source,"<rdf:RDF");let message;try{await produce(settings);}catch(error){message=error.message;}
let afterFailure;try{afterFailure=await readFile(receiptPath(),"utf8");}catch(error){if(error.code!=="ENOENT")throw error;}
const released=await custody();await writeFile(source,original);await produce(settings);
result={message,receiptPreserved:afterFailure===previous,released,outputs:(await receipt()).outputs.length,...await custody()};
`);
    expect(result).toEqual({
      message: expect.stringMatching(/RDF|XML|document|parse/iu),
      receiptPreserved: true,
      released: { active: 0, locks: 0 },
      outputs: 4,
      active: 0,
      locks: 0,
    });
  },
  26000,
);

test("another report directory cannot enter while the actual receipt rename is sealing the same output", async () => {
  const result = await nativeLifecycleScenario(
    `
settings.reportDirectory=settings.repositoryDirectory+"/reports-a";
const entered=deferred(),release=deferred();let paused=false;
state.beforeRename=async(_from,to)=>{if(!paused&&String(to).endsWith("full-ontology-build.json")){paused=true;entered.resolve();await release.promise;}};
const first=buildWebsite(settings);first.catch(()=>{});
await Promise.race([entered.promise,first.then(()=>{throw Error("Receipt sealing missed native rename gate");},error=>{throw error;})]);
const [contender]=await Promise.allSettled([buildWebsite({...settings,reportDirectory:settings.repositoryDirectory+"/reports-b"})]);
const held=await custody();release.resolve();await first;
result={paused,contender:contender.status,held,outputs:(await receipt()).outputs.length,...await custody()};
`,
    { observeSealing: true },
  );
  expect(result).toEqual({
    paused: true,
    contender: "rejected",
    held: { active: 1, locks: 2 },
    outputs: 4,
    active: 0,
    locks: 0,
  });
}, 26000);

test("native construction failure leaves no custody and a fresh invocation succeeds", async () => {
  const result = await nativeLifecycleScenario(
    `
const primary=new Error("native construction denied once");state.beforeCreate=()=>{if(state.createCalls===1)throw primary;};
let captured;try{await buildWebsite(settings);}catch(error){captured=error;}
const afterFailure=await custody();const callsAfterFailure=state.buildCalls;
await buildWebsite(settings);
result={sameError:captured===primary,afterFailure,callsAfterFailure,createCalls:state.createCalls,buildCalls:state.buildCalls,outputs:(await receipt()).outputs.length,...await custody()};
`,
    { observeVite: true },
  );
  expect(result).toEqual({
    sameError: true,
    afterFailure: { active: 0, locks: 0 },
    callsAfterFailure: 0,
    createCalls: 2,
    buildCalls: 1,
    outputs: 4,
    active: 0,
    locks: 0,
  });
}, 26000);

test.each(["watch", "empty-output"])(
  "effective native %s refuses before build or custody and allows a fresh retry",
  async (fault) => {
    const result = await nativeLifecycleScenario(
      `
await buildWebsite(settings);const before=await inventory(settings.outputDirectory),priorReceipt=await readFile(receiptPath(),"utf8");let injected=false;
state.created=builder=>{if(state.createCalls===2){const build=builder.environments.client.config.build;${fault === "watch" ? "build.watch={};injected=Boolean(build.watch);" : "build.rolldownOptions.output=[];injected=Array.isArray(build.rolldownOptions.output)&&build.rolldownOptions.output.length===0;"}}};
let message,errorName;try{await buildWebsite(settings);}catch(error){message=error.message;errorName=error.name;}
const failedBuildCalls=state.buildCalls,afterFailure=await custody();
const outputUnchanged=isDeepStrictEqual(before,await inventory(settings.outputDirectory)),receiptUnchanged=priorReceipt===await readFile(receiptPath(),"utf8");
await buildWebsite(settings);
result={message,errorName,injected,outputUnchanged,receiptUnchanged,failedBuildCalls,afterFailure,buildCalls:state.buildCalls,outputs:(await receipt()).outputs.length,...await custody()};
`,
      { observeVite: true },
    );
    expect(result).toMatchObject({
      injected: true,
      errorName: "Error",
      outputUnchanged: true,
      receiptUnchanged: true,
      failedBuildCalls: 1,
      afterFailure: { active: 0, locks: 0 },
      buildCalls: 2,
      outputs: 4,
      active: 0,
      locks: 0,
    });
    expect(result.message).toBe(
      "Website publication requires one writable output and no watch mode. Use npm run build:verify for a one-shot build.",
    );
  },
  26000,
);

test("a genuine module failure retains its primary cause, aborts custody and permits a fresh rebuild", async () => {
  const result = await nativeLifecycleScenario(`
await buildWebsite(settings);await writeFile(settings.outputDirectory+"/sentinel.txt","preserve");
const page=settings.sourceDirectory+"/ontology.html",original=await readFile(page,"utf8");
await writeFile(page,original.replace("</body>",'<script type="module" src="./missing.js"></script></body>'));
let message;try{await buildWebsite(settings);}catch(error){message=error.message;}
const afterFailure=await custody(),sentinel=await readFile(settings.outputDirectory+"/sentinel.txt","utf8");
await writeFile(page,original);await buildWebsite(settings);
result={message,afterFailure,sentinel,outputs:(await receipt()).outputs.length,...await custody()};
`);
  expect(result).toMatchObject({
    afterFailure: { active: 0, locks: 0 },
    sentinel: "preserve",
    outputs: 4,
    active: 0,
    locks: 0,
  });
  expect(result.message).toContain("missing.js");
}, 26000);

test.each(["website", "standalone"])(
  "failed %s admission rollback retains both locks and public custody without writing",
  async (kind) => {
    const result = await nativeLifecycleScenario(
      `
await buildWebsite(settings);await writeFile(settings.outputDirectory+"/sentinel.txt","prior-output");
const before=await inventory(settings.outputDirectory),invalid='{"schemaVersion":-1}';
await writeFile(receiptPath(),invalid);const nativeBuildsBefore=state.buildCalls;
let sourceReads=0,outputWrites=0;state.beforeRead=path=>{if(String(path).startsWith(settings.sourceDirectory))sourceReads++;};
state.beforeWrite=path=>{if(String(path).startsWith(settings.outputDirectory))outputWrites++;};
state.captureActiveHandles=true;state.denyCleanup=true;state.cleanupError=Object.assign(new Error("native rollback lock removal denied"),{code:"EACCES"});
let captured;try{await ${kind === "website" ? "buildWebsite" : "createFullVersions"}(settings);}catch(error){captured=error;}
const messages=[],seen=new Set();function visit(error){if(!error||seen.has(error))return;seen.add(error);messages.push(error.message);visit(error.cause);for(const nested of error.errors??[])visit(nested);}visit(captured);
// Inspect the failed owner's retained state. Never start a competing writer
// merely because a broken rollback may already have dropped its public token.
result={messages,sourceReads,outputWrites,activeHandleFds:(state.activeHandles??[]).map(handle=>handle.fd),nativeBuilds:state.buildCalls-nativeBuildsBefore,outputUnchanged:isDeepStrictEqual(before,await inventory(settings.outputDirectory)),receiptUnchanged:invalid===await readFile(receiptPath(),"utf8"),...await custody()};
`,
      { denyCleanup: true, observeReads: true, observeVite: true },
    );
    expect(result).toMatchObject({
      sourceReads: 0,
      outputWrites: 0,
      nativeBuilds: 0,
      outputUnchanged: true,
      receiptUnchanged: true,
      active: 1,
      locks: 2,
      activeHandleFds: [-1],
    });
    expect(result.messages).toEqual(
      expect.arrayContaining([
        "Invalid prior full ontology ownership receipt",
        "native rollback lock removal denied",
      ]),
    );
  },
  26000,
);

test("denied native lock deletion retains recovery custody and the original build error", async () => {
  const result = await nativeLifecycleScenario(
    `
await writeFile(settings.sourceDirectory+"/ontology.html",'<!doctype html><html><head><title>Failure</title></head><body><script type="module" src="./missing.js"></script></body></html>');
state.captureActiveHandles=true;state.denyCleanup=true;state.cleanupError=Object.assign(new Error("native full lock removal denied"),{code:"EACCES"});
let captured;try{await buildWebsite(settings);}catch(error){captured=error;}
result={message:captured?.message,cause:captured?.cause?.message,errors:captured?.errors?.map(e=>e.message),denials:state.denials,activeHandleFds:(state.activeHandles??[]).map(handle=>handle.fd),...await custody()};
`,
    { denyCleanup: true },
  );
  expect(result).toMatchObject({ active: 1, locks: 2, activeHandleFds: [-1] });
  expect(
    [result.message, result.cause, ...(result.errors ?? [])].some((message) =>
      message?.includes("missing.js"),
    ),
  ).toBe(true);
  expect(
    [result.message, ...(result.errors ?? [])].some((message) =>
      message?.includes("native full lock removal denied"),
    ),
  ).toBe(true);
}, 26000);

test("six real Terser chunks survive an overlapping independent publication attempt", async () => {
  const result = await nativeLifecycleScenario(
    `
settings.mode="production";
const imports=[];for(let i=0;i<5;i++){imports.push('import("./chunk-'+i+'.js")');await writeFile(settings.sourceDirectory+"/chunk-"+i+".js",'export function calculate(value){const table=['+Array.from({length:8000},(_,n)=>n+i).join(',')+'];return table.map(item=>item+value).reduce((a,b)=>a+b,0);}');}
await writeFile(settings.sourceDirectory+"/main.js",'Promise.all(['+imports.join(',')+']).then(modules=>{window.minifierFixture=modules.map(m=>m.calculate(2));});');
await writeFile(settings.sourceDirectory+"/ontology.html",'<!doctype html><html><head><title>Minifier</title></head><body><script type="module" src="./main.js"></script></body></html>');
const entered=deferred(),release=deferred();let renderCalls=0,closes=0,minifier,workers;
state.created=builder=>{const env=builder.environments.client;env.config.build.terserOptions.maxWorkers=1;workers=env.config.build.terserOptions.maxWorkers;minifier=env.config.build.minify;
const terser=env.plugins.find(plugin=>plugin.name==="vite:terser");if(!terser)throw Error("Expected production Terser");
const render=terser.renderChunk.handler??terser.renderChunk,close=terser.closeBundle.handler??terser.closeBundle;
terser.renderChunk=async function(...args){const result=render.call(this,...args);result.catch(()=>{});if(++renderCalls===6)entered.resolve();await release.promise;return result;};
terser.closeBundle=async function(...args){closes++;return close.call(this,...args);};};
const first=buildWebsite(settings);first.catch(()=>{});await Promise.race([entered.promise,first.then(()=>{throw Error("Incumbent missed six-chunk gate");},error=>{throw error;})]);
await writeFile(settings.outputDirectory+"/sentinel.txt","incumbent");
const beforeBuilds=state.buildCalls;const [contender]=await Promise.allSettled([buildWebsite(settings)]);
const afterBuilds=state.buildCalls,closesDuringIncumbent=closes,held=await custody();release.resolve();const [owner]=await Promise.allSettled([first]);
const ownerReceipt=await receipt(),ownerInventory=await inventory(settings.outputDirectory);
const ownerProducts={chunks:(await names(settings.outputDirectory)).filter(n=>n.endsWith(".js")).length,outputs:ownerReceipt.outputs.length,fullProductsValid:ownerReceipt.outputs.every(output=>ownerInventory[output.path]===output.sha256),sentinel:await readFile(settings.outputDirectory+"/sentinel.txt","utf8"),...await custody()};
state.created=undefined;await buildWebsite(settings);
result={owner:owner.status,ownerMessage:owner.reason?.message,ownerProducts,contender:contender.status,beforeBuilds,afterBuilds,closesDuringIncumbent,held,workers,minifier,chunks:(await names(settings.outputDirectory)).filter(n=>n.endsWith(".js")).length,outputs:(await receipt()).outputs.length,sentinel:await readFile(settings.outputDirectory+"/sentinel.txt","utf8"),...await custody()};
`,
    { observeVite: true },
  );
  expect(result).toMatchObject({
    owner: "fulfilled",
    contender: "rejected",
    beforeBuilds: 1,
    afterBuilds: 1,
    closesDuringIncumbent: 0,
    held: { active: 1, locks: 2 },
    ownerProducts: {
      chunks: 6,
      outputs: 4,
      fullProductsValid: true,
      sentinel: "incumbent",
      active: 0,
      locks: 0,
    },
    workers: 1,
    minifier: "terser",
    chunks: 6,
    outputs: 4,
    sentinel: "incumbent",
    active: 0,
    locks: 0,
  });
}, 26000);

test.each([["--watch"], ["--unexpected"]])(
  "the publication command refuses arguments %j before any build",
  async (...args) => {
    const { root } = await fixture();
    const runnerDirectory = join(root, "scripts/build");
    const sentinel = join(root, "unexpected-publication.txt");
    await mkdir(runnerDirectory, { recursive: true });
    const runner = join(runnerDirectory, "runWebsiteBuild.mjs");
    await writeFile(
      runner,
      await readFile(
        fileURLToPath(
          new URL("../../scripts/build/runWebsiteBuild.js", import.meta.url),
        ),
      ),
    );
    await writeFile(
      join(runnerDirectory, "createWebsiteConfig.js"),
      `
import {writeFile} from "node:fs/promises";
export const WEBSITE_BUILD_COMMAND="npm run build:verify";
export async function buildWebsite(settings){await writeFile(${JSON.stringify(sentinel)},JSON.stringify(settings));}
`,
    );
    try {
      let exit = 0,
        diagnostic = "";
      try {
        await promisify(execFile)(process.execPath, [runner, ...args], {
          cwd: root,
          timeout: 10000,
          windowsHide: true,
        });
      } catch (error) {
        exit = error.code;
        diagnostic = error.stderr;
      }
      expect(exit).not.toBe(0);
      expect(diagnostic).toMatch(/argument|one-shot|build:verify/iu);
      await expect(readFile(sentinel)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(readdir(join(root, ".sdlc"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      // Positive control proves the copied runner's own path geometry reaches
      // only this fixture module when publication is deliberately admitted.
      await promisify(execFile)(process.execPath, [runner], {
        cwd: root,
        timeout: 10000,
        windowsHide: true,
      });
      expect(JSON.parse(await readFile(sentinel, "utf8"))).toEqual({
        repositoryDirectory: root,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  12000,
);

test("the actual development server serves HTML and native HMR without publication custody", async () => {
  const result = await nativeLifecycleScenario(`
const modulePath=settings.sourceDirectory+"/hmr.js";
await writeFile(modulePath,'export const value=1;if(import.meta.hot)import.meta.hot.accept();');
await writeFile(settings.sourceDirectory+"/ontology.html",'<!doctype html><html><head><title>Development</title></head><body><script type="module" src="./hmr.js"></script></body></html>');
const dev=await createWebsiteDevelopmentConfig(settings);
const server=await createServer({...dev,configFile:false,logLevel:"silent",server:{host:"127.0.0.1",port:0,strictPort:true}});
let socket,update,response,html;
try{
 await server.listen();const port=server.httpServer.address().port;
 response=await fetch('http://127.0.0.1:'+port+'/ontology/ontology.html');html=await response.text();
 await fetch('http://127.0.0.1:'+port+'/ontology/hmr.js');
 socket=new WebSocket('ws://127.0.0.1:'+port+'/ontology/?token='+server.config.webSocketToken,'vite-hmr');
 update=await new Promise((resolve,reject)=>{socket.addEventListener("error",()=>reject(Error("HMR socket failed")));socket.addEventListener("message",event=>{const message=JSON.parse(event.data);if(message.type==="connected")writeFile(modulePath,'export const value=2;if(import.meta.hot)import.meta.hot.accept();').catch(reject);if(message.type==="update")resolve(message);});});
}finally{socket?.close();await server.close();}
let hasCustody=false;try{await readdir(settings.repositoryDirectory+"/.sdlc");hasCustody=true;}catch(error){if(error.code!=="ENOENT")throw error;}
result={status:response.status,clientInjected:html.includes('/@vite/client'),updateType:update.type,updatedPaths:update.updates.map(item=>item.path),custody:hasCustody};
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

test("the development configuration refuses native programmatic publication", async () => {
  const result = await nativeLifecycleScenario(`
const dev=await createWebsiteDevelopmentConfig(settings);
let message=null;
try{await build({...dev,configFile:false,logLevel:"silent"});}catch(error){message=error.message;}
result={message,outputs:await names(settings.outputDirectory),...await custody()};
`);
  expect(result).toEqual({
    message: expect.stringContaining("npm run build:verify"),
    outputs: [],
    active: 0,
    locks: 0,
  });
});

test("the unmanaged native Vite CLI refuses the repository publication config", async () => {
  const { root } = await fixture();
  const configPath = join(root, "vite.config.mjs");
  await writeFile(
    configPath,
    `
import repositoryConfig from ${JSON.stringify(new URL("../../vite.config.mjs", import.meta.url).href)};
export default async environment=>{
  // Exercise repository admission, but never return its live output settings.
  await repositoryConfig(environment);
  throw Error("Unmanaged publication was admitted unexpectedly");
};
`,
  );
  try {
    let exitCode = 0;
    let diagnostic = "";
    try {
      await promisify(execFile)(
        process.execPath,
        [
          fileURLToPath(
            new URL("../../bin/vite.js", import.meta.resolve("vite")),
          ),
          "build",
          "--config",
          configPath,
          "--configLoader",
          "native",
        ],
        { cwd: root, timeout: 18000, windowsHide: true },
      );
    } catch (error) {
      exitCode = error.code;
      diagnostic = error.stderr;
    }
    expect(exitCode).not.toBe(0);
    expect(diagnostic).toContain("npm run build:verify");
    await expect(readdir(join(root, "dist"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 22000);
