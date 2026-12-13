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
import {createBuilder} from ${JSON.stringify(import.meta.resolve("vite"))};
import {createWebsiteConfig} from ${JSON.stringify(new URL("../../scripts/build/createWebsiteConfig.js", import.meta.url).href)};
import {writeFile,readFile,readdir} from "node:fs/promises";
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
  return {
    environment: {},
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
    await expect(
      hooks(config, "buildEnd", owner, primary),
    ).rejects.toMatchObject({ cause: primary });
    expect(await activeCount(root)).toBe(1);
    expect(fullStates[0].lock.fd).toBeGreaterThanOrEqual(0);
    await hooks(config, "closeBundle", owner);
    expect(release).not.toHaveBeenCalled();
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

test("an ordinary failure's second native close cannot release a later writer", async () => {
  const result = await nativeLifecycleScenario(`
const firstClose=deferred(),releaseFirst=deferred(),secondStarted=deferred(),releaseSecond=deferred(),lateClose=deferred();
let starts=0,closes=0;
config.plugins.push({name:"fixture-double-close",
buildStart:{order:"post",sequential:true,async handler(){if(++starts===1)throw Error("original first build failure");if(starts===2){secondStarted.resolve();await releaseSecond.promise;}}},
closeBundle:{order:"post",sequential:true,async handler(){closes++;if(closes===1){firstClose.resolve();await releaseFirst.promise;}else if(closes===2)lateClose.resolve();}}});
const builder=await builderFor();
const first=builder.build(builder.environments.client);first.catch(()=>{});
await firstClose.promise;
const second=builder.build(builder.environments.client);second.catch(()=>{});
await Promise.race([secondStarted.promise,second.then(()=>{throw Error("contender finished before start gate");},error=>{throw error;})]);
const before=await active();releaseFirst.resolve();await lateClose.promise;
const after=await active();releaseSecond.resolve();
const [owner,contender]=await Promise.allSettled([first,second]);
const receipt=JSON.parse(await readFile(settings.repositoryDirectory+"/.sdlc/runtime/policy-reports/full-ontology-build.json","utf8"));
result={before,after,owner:owner.status,message:owner.reason?.message,contender:contender.status,outputs:receipt.outputs.length,active:await active(),closes};
`);
  expect(result).toMatchObject({
    before: 1,
    after: 1,
    owner: "rejected",
    contender: "fulfilled",
    outputs: 4,
    active: 0,
  });
  expect(result.message).toContain("original first build failure");
}, 22000);

test.each(["renderStart", "generateBundle"])(
  "native watch handles %s failure after successful buildEnd",
  async (hook) => {
    const verified = hook === "renderStart";
    const result = await nativeLifecycleScenario(`
let starts=0,successfulBuildEnds=0,errors=0,renderErrors=0;
const verified=${JSON.stringify(verified)};
const done=deferred();const messages=[];
config.plugins.push({name:"fixture-output-failure",
buildStart(){starts++;},buildEnd(error){if(!error)successfulBuildEnds++;},
[${JSON.stringify(hook)}]:{order:"pre",handler(){if(starts===1)throw Error("original output-stage failure");}},
renderError(error){renderErrors++;messages.push(error.message);},
closeBundle:{order:"post",sequential:true,handler(){if(verified&&starts===2)done.resolve();}}});
const builder=await builderFor(true),watcher=await builder.build(builder.environments.client);
watcher.on("event",event=>{if(event.code==="ERROR"){errors++;messages.push(event.error.message);if(errors===1)writeFile(settings.sourceDirectory+"/ontology.html",'<!doctype html><html><head><title>Recovered</title></head><body>Recovered</body></html>');else if(!verified)done.resolve();}});
await done.promise;await watcher.close();
let receipt;
try{receipt=JSON.parse(await readFile(settings.repositoryDirectory+"/.sdlc/runtime/policy-reports/full-ontology-build.json","utf8"));}catch(error){if(error.code!=="ENOENT")throw error;}
const locks=(await readdir(settings.repositoryDirectory+"/.sdlc/runtime/policy-reports")).filter(name=>name.endsWith(".lock")).length;
result={starts,successfulBuildEnds,errors,renderErrors,messages,outputs:receipt?.outputs.length,active:await active(),locks};
`);
    expect(
      result.messages.some((message) =>
        message.includes("original output-stage failure"),
      ),
    ).toBe(true);
    if (verified) {
      expect(result).toMatchObject({
        starts: 2,
        successfulBuildEnds: 2,
        errors: 1,
        renderErrors: 1,
        outputs: 4,
        active: 0,
        locks: 0,
      });
    } else {
      // Rolldown supplies neither renderError nor closeBundle for this failure.
      // A later cycle must refuse promptly and preserve unverified custody.
      expect(result).toMatchObject({
        starts: 1,
        successfulBuildEnds: 1,
        errors: 2,
        renderErrors: 0,
        active: 1,
        locks: 1,
      });
      expect(result.outputs).toBeUndefined();
      expect(result.messages.at(-1)).toMatch(
        /unverified.*custody|custody.*unverified/iu,
      );
    }
  },
  22000,
);

test("a competing native watcher reports ERROR without an unhandled rejection", async () => {
  const result = await nativeLifecycleScenario(`
const held=deferred(),release=deferred(),contenderError=deferred(),ownerClosed=deferred();
const unhandled=[];process.on("unhandledRejection",error=>{unhandled.push(error.message);contenderError.resolve();});
let starts=0,ownerWritten=false;
config.plugins.push({name:"fixture-watcher-contention",buildStart:{order:"post",sequential:true,async handler(){if(++starts===1){held.resolve();await release.promise;}}},writeBundle(){ownerWritten=true;},closeBundle:{order:"post",sequential:true,handler(){if(ownerWritten)ownerClosed.resolve();}}});
const builder=await builderFor(true),owner=await builder.build(builder.environments.client);
await held.promise;
const contender=await builder.build(builder.environments.client);let errors=0,message;
contender.on("event",event=>{if(event.code==="ERROR"){errors++;message=event.error.message;contenderError.resolve();}});
await contenderError.promise;const heldActive=await active();await contender.close();
release.resolve();await ownerClosed.promise;await owner.close();
result={unhandled,errors,message,heldActive,active:await active()};
`);
  expect(result).toMatchObject({
    unhandled: [],
    errors: 1,
    heldActive: 1,
    active: 0,
  });
  expect(result.message).toMatch(/publication|custody|active|reserved/iu);
}, 22000);

test("native watcher shutdown during pending close permits a clean later writer", async () => {
  const result = await nativeLifecycleScenario(`
const closing=deferred(),release=deferred(),closed=deferred();let closes=0;
config.plugins.push({name:"fixture-shutdown-during-close",closeBundle:{order:"pre",sequential:true,async handler(){if(++closes===1){closing.resolve();await release.promise;}}}});
config.plugins.push({name:"fixture-shutdown-settled",closeBundle:{order:"post",sequential:true,handler(){closed.resolve();}}});
const builder=await builderFor(true),watcher=await builder.build(builder.environments.client);
await closing.promise;const shutdown=watcher.close();const heldActive=await active();release.resolve();await closed.promise;await shutdown;
const next=await builder.build(builder.environments.client);const done=deferred();let errors=0;
next.on("event",event=>{if(event.code==="ERROR"){errors++;done.resolve();}if(event.code==="BUNDLE_END")done.resolve();});
await done.promise;await next.close();
// Vite does not await result.close; the post-close callback is the finalizer witness.
while(await active())await new Promise(r=>setTimeout(r,10));
result={heldActive,errors,active:await active()};
`);
  expect(result).toEqual({ heldActive: 1, errors: 0, active: 0 });
}, 22000);

test("native watch serializes successful, failed and recovered writer cycles", async () => {
  const { root, settings } = await fixture();
  const runner = join(root, "watch.mjs");
  await writeFile(
    runner,
    `
import {createBuilder} from ${JSON.stringify(import.meta.resolve("vite"))};
import {createWebsiteConfig} from ${JSON.stringify(new URL("../../scripts/build/createWebsiteConfig.js", import.meta.url).href)};
import {writeFile,readFile,readdir} from "node:fs/promises";
const settings=${JSON.stringify(settings)};
const config=await createWebsiteConfig(settings);
const page=settings.sourceDirectory+"/ontology.html",original=await readFile(page,"utf8");
let starts=0,closes=0,errors=0,options=0,watchMode,firstClosing=false,overlap=false,unblock;
const errorMessages=[];
const trace=[];
const gate=new Promise(r=>unblock=r);
let finished,failed;const done=new Promise((r,j)=>{finished=r;failed=j;});
config.plugins.unshift({name:"fixture-watch-arrival",buildStart:{order:"pre",sequential:true,handler(){if(firstClosing){overlap=true;unblock();}}}});
config.plugins.push({name:"fixture-watch-lifecycle",
options(){options++;watchMode=this.meta.watchMode;},
buildStart:{order:"post",sequential:true,handler(){starts++;trace.push("start:"+starts);if(firstClosing)throw Error("next writer entered before prior finalization");if(starts===3)throw Error("original failed watch cycle");}},
buildEnd(error){trace.push("buildEnd:"+starts+":"+(error?.message??"ok"));},
closeBundle:{order:"pre",sequential:true,async handler(){trace.push("close-pre:"+starts);if(closes===0){firstClosing=true;await gate;firstClosing=false;}}}});
config.plugins.push({name:"fixture-watch-settled",closeBundle:{order:"post",sequential:true,handler(){closes++;trace.push("close-post:"+starts);if(starts===4)finished();}}});
const builder=await createBuilder({...config,configFile:false,logLevel:"silent",build:{...config.build,watch:{buildDelay:20}}});
const watcher=await builder.build(builder.environments.client);
let ends=0;
watcher.on("event",async event=>{
 trace.push(event.code+":"+starts);
 if(event.code==="BUNDLE_END"){
  ends++;
  if(ends===1){writeFile(page,original.replace("Fixture</body>","Changed</body>")).catch(failed);}
  else if(ends===2){await writeFile(page,original.replace("Fixture</body>","Fail next</body>"));}
 }
 if(event.code==="ERROR"){errors++;errorMessages.push(event.error.message);if(errors===1)writeFile(page,original.replace("Fixture</body>","Recovered</body>")).catch(failed);else failed(event.error);}
});
let timeout;
try{await Promise.race([done,new Promise((_,j)=>{timeout=setTimeout(()=>j(Error("watch recovery timeout")),12000);})]);}
finally{clearTimeout(timeout);unblock();await watcher.close();}
const controls=await readdir(settings.repositoryDirectory+"/.sdlc/runtime/ontology-query-publications");
const reports=await readdir(settings.repositoryDirectory+"/.sdlc/runtime/policy-reports");
let receipt;
try{receipt=JSON.parse(await readFile(settings.repositoryDirectory+"/.sdlc/runtime/policy-reports/full-ontology-build.json","utf8"));}catch(error){if(error.code!=="ENOENT")throw error;}
await writeFile(${JSON.stringify(join(root, "watch-result.json"))},JSON.stringify({starts,closes,errors,errorMessages,trace,options,watchMode,overlap,outputs:receipt?.outputs.length,active:controls.filter(n=>n.endsWith(".active")).length,locks:reports.filter(n=>n.endsWith(".lock")).length}));
`,
  );
  try {
    await promisify(execFile)(process.execPath, [runner], {
      cwd: root,
      timeout: 22000,
      windowsHide: true,
    });
    const result = JSON.parse(
      await readFile(join(root, "watch-result.json"), "utf8"),
    );
    expect(result).toMatchObject({
      starts: 4,
      closes: 4,
      errors: 1,
      options: 1,
      watchMode: true,
      overlap: true,
      outputs: 4,
      active: 0,
      locks: 0,
    });
    expect(result.errorMessages[0]).toContain("original failed watch cycle");
    expect(
      result.trace.some(
        (entry) =>
          entry.startsWith("buildEnd:3:") &&
          entry.includes("original failed watch cycle"),
      ),
    ).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 25000);

test("a watch cycle can recover after a verified abort without a close callback", async () => {
  const { root, settings } = await fixture();
  const config = await createWebsiteConfig(settings);
  const owner = { ...context(), meta: { watchMode: true } };
  const primary = new Error("failed watch cycle without a close result");
  try {
    await start(config, owner);
    await hooks(config, "buildEnd", owner, primary);
    expect(await activeCount(root)).toBe(0);
    expect(release.mock.calls[0][1]).toBe(primary);
    // Watch options runs once. Reuse its native writer across ERROR events
    // that provide no result for the adapter to close.
    await hooks(config, "buildStart", owner);
    await hooks(config, "buildEnd", owner);
    await write(config, owner);
    await hooks(config, "closeBundle", owner);
    expect(await activeCount(root)).toBe(0);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(2);
    expect(release.mock.calls[1][1]).toBeUndefined();
    await hooks(config, "closeWatcher", owner);
  } finally {
    await cleanupOwners();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test("interrupted native options leaves no custody and the same or a fresh builder can recover", async () => {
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
    expect(result.retry).toBe("fulfilled");
    expect(result.recovered).toBe("fulfilled");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
