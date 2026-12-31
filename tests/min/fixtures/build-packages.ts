import "./home-guard.ts";
// Guard cases for the Maven, Gradle, .NET and Swift packages of the package model (loki-ts/src/runner/repo_profile.ts). Hermetic: throwaway git
// repositories under the work dir; no build tool is run. Usage: bun build-packages.ts <repo root> <work dir>. Prints "OK <leg>" or "NO <leg>".
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [ROOT, WORK] = process.argv.slice(2) as [string, string];
const src = (p: string): string => join(ROOT, "loki-ts/src", p);
const { manifestModel } = await import(src("runner/repo_profile.ts"));
const { validateAnswer } = await import(src("project_model/schema.ts"));
const { scopedSuites } = await import(src("project_model/package_suite.ts"));
const { hasNestedManifest } = await import(src("project_model/discover.ts"));
mkdirSync(WORK, { recursive: true });
const T = mkdtempSync(join(WORK, "build-"));

type Row = { root: string; commands: { test: { cmd: string; cwd: string } | null }; dependsOn?: string[] };
function repo(name: string, files: Record<string, string>): string {
  const dir = join(T, name);
  for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); }
  for (const a of [["init", "-q"], ["add", "-A"]]) if (spawnSync("git", a, { cwd: dir }).status !== 0) throw new Error(`git ${a[0]} in ${name}`);
  return dir;
}
const rows = (dir: string): Row[] => ((manifestModel(dir) as { packages?: Row[] } | null)?.packages ?? []);
const row = (dir: string, root: string): Row | undefined => rows(dir).find((r) => r.root === root);
const cmd = (dir: string, root: string): string | null | undefined => { const r = row(dir, root); return r ? r.commands.test?.cmd ?? null : undefined; };
const valid = (dir: string): boolean => (validateAnswer(dir, manifestModel(dir)) as { ok: boolean }).ok;
/** The package folders whose suite verify would run for these changed files. */
function runs(dir: string, ...changed: string[]): string {
  const all = rows(dir), specs = all.filter((r) => r.commands.test).map((r) => ({ cwd: r.commands.test!.cwd }));
  const deps = (root: string): string[] => all.find((r) => r.root === root)?.dependsOn ?? all.map((r) => r.root);
  return (scopedSuites(specs, changed, deps, all.map((r) => r.root)) as { run: { cwd: string }[] }).run.map((s) => s.cwd).sort().join(",");
}
const leg = (name: string, ok: boolean): void => console.log(`${ok ? "OK" : "NO"} ${name}`);

const pom = (id: string, more = ""): string => `<project><modelVersion>4.0.0</modelVersion><groupId>demo</groupId><artifactId>${id}</artifactId><version>1</version>${more}</project>`;
const needs = (id: string): string => `<dependencies><dependency><groupId>demo</groupId><artifactId>${id}</artifactId><version>1</version></dependency></dependencies>`;
const reactor = repo("maven", {
  "pom.xml": pom("parent", "<modules><module>core</module><module>app</module><module>util</module></modules>"),
  "core/pom.xml": pom("core"), "core/src/main/java/C.java": "class C {}", "app/pom.xml": pom("app", needs("core")), "app/src/main/java/A.java": "class A {}",
  "util/pom.xml": pom("util"), "util/src/main/java/U.java": "class U {}",
});
leg("maven: a module's command builds what it needs from the reactor root", cmd(reactor, "core") === "mvn -B test -f ../pom.xml -pl core -am" && cmd(reactor, ".") === null && valid(reactor));
leg("maven: a change in a module runs it and what depends on it", runs(reactor, "core/src/main/java/C.java") === "app,core");
leg("maven: a change to the parent build file runs every module", runs(reactor, "pom.xml") === "app,core,util");

const gradle = repo("gradle", {
  "settings.gradle": "include ':lib',\n    ':app'\n", "gradlew": "#!/bin/sh\n", "lib/build.gradle": "plugins { id 'java-library' }\n",
  "app/build.gradle": "plugins { id 'com.android.application' }\ndependencies { implementation project(':lib') }\n",
});
leg("gradle: an Android module runs its debug unit tests, another module its test task",
  !!cmd(gradle, "app")?.startsWith("../gradlew :app:testDebugUnitTest -i --console=plain -I ") && !!cmd(gradle, "lib")?.startsWith("../gradlew :lib:cleanTest :lib:test -i ") && valid(gradle));
leg("gradle: a change in a library runs the app that references it", runs(gradle, "lib/src/main/java/L.java") === "app,lib");

const computed = repo("computed", { "settings.gradle": "['a', 'b'].each { include it }\n", "a/build.gradle": "", "b/build.gradle": "" });
leg("gradle: a computed include gives no Gradle package", manifestModel(computed) === null);

const ref = (to: string): string => `<ItemGroup><ProjectReference Include="..\\${to}\\${to}.csproj" /></ItemGroup>`;
const lib = '<Project Sdk="Microsoft.NET.Sdk"></Project>';
const tests = (to: string): string => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.0.0" /></ItemGroup>${ref(to)}</Project>`;
const net = repo("dotnet", {
  "one/One.sln": "", "one/Calc/Calc.csproj": lib, "one/Calc.Tests/Calc.Tests.csproj": tests("Calc"),
  "two/Two.sln": "", "two/Svc/Svc.csproj": lib, "two/tests/Svc.Tests.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /><ProjectReference Include="..\\Svc\\Svc.csproj" /></ItemGroup></Project>',
});
leg("dotnet: a change in the second solution runs its test project only", runs(net, "two/Svc/S.cs") === "two/tests" && valid(net) && hasNestedManifest(net));
leg("dotnet: a project that is no test project has no test command", cmd(net, "one/Calc") === null && cmd(net, "one/Calc.Tests") === "dotnet test Calc.Tests.csproj --nologo --logger 'console;verbosity=normal'");

const mixed = repo("mixed", {
  "package.json": '{"name":"web","scripts":{"test":"node --test"}}', "pom.xml": pom("parent", "<modules><module>core</module></modules>"),
  "core/pom.xml": pom("core"), "core/src/main/java/C.java": "class C {}",
});
leg("package.json beside pom.xml: the root row reads as before and the module is added", cmd(mixed, ".") === "npm test" && !!cmd(mixed, "core") && valid(mixed));
leg("package.json beside pom.xml: a change in a module still runs the root suite", runs(mixed, "core/src/main/java/C.java") === ".,core");

const hidden = repo("hidden", { "settings.gradle": "include ':lib', ':e2e'\n", "lib/build.gradle": "", "e2e/build.gradle": "", "e2e/src/test/java/E.java": "class E {}" });
leg("a build module with tests in a folder that is not listed leaves the repository as before", manifestModel(hidden) === null);
const wired = repo("wired", { "settings.gradle": "include ':lib', ':app'\n", "build.gradle": "project(':app') { dependencies { implementation project(':lib') } }\n", "lib/build.gradle": "", "app/build.gradle": "" });
leg("gradle: edges wired from the root script are unknown, so a library change still runs the app", runs(wired, "lib/src/main/java/L.java") === "app,lib");
const renamed = repo("renamed", { "settings.gradle": "include ':lib', ':app'\n", "lib/build.gradle": "", "app/app.gradle": "" });
leg("gradle: an included project with no build file leaves no Gradle package", manifestModel(renamed) === null);

const chain = repo("chain", {
  "Three.sln": "", "Core/Core.csproj": lib, "Api/Api.csproj": `<Project Sdk="Microsoft.NET.Sdk">${ref("Core")}</Project>`,
  "Api.Tests/Api.Tests.csproj": tests("Api"), "Other/Other.csproj": lib, "Other.Tests/Other.Tests.csproj": tests("Other"),
});
leg("dotnet: a change under a library with no tests reaches the tests two references up", runs(chain, "Core/C.cs") === "Api.Tests");
// Which test projects stand in for the tests of a library that has none: only those that reference it, never one that merely sits in its folder.
const { testsThroughDependents } = await import(src("project_model/package_suite.ts"));
const through = (dir: string, lib: string): string => testsThroughDependents({ packages: () => rows(dir), dependsOn: () => ["Calc"] }, dir, lib).map((p: { root: string }) => p.root).join(",");
leg("dotnet: a library is tested by the test project that references it, through another library", through(chain, "Core") === "Api.Tests");
const nested = repo("nested", { "Calc/Calc.csproj": lib, "Calc/Spec/Spec.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /></ItemGroup></Project>' });
leg("dotnet: a test project in a library's folder that does not reference it does not count as its tests", cmd(nested, "Calc") === null && !!cmd(nested, "Calc/Spec") && through(nested, "Calc") === "");
const unbuilt = repo("unbuilt", { "Calc/Calc.csproj": lib, "Calc.Tests/Calc.Tests.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /></ItemGroup><ItemGroup Condition="false"><ProjectReference Include="..\\Calc\\Calc.csproj" /></ItemGroup></Project>' });
leg("dotnet: a reference under a condition does not count as tests of the library", !!cmd(unbuilt, "Calc.Tests") && through(unbuilt, "Calc") === "");
// A module the root build lists is run from the root, scoped to that module.
const { commandFor } = await import(src("util/check_result.ts"));
const { projectApi } = await import(src("project_model/api.ts"));
const listed = repo("listed", { "settings.gradle": "include 'a', 'b'\n", "a/build.gradle": "", "a/src/test/java/demo/CalcTest.java": "package demo;\nclass CalcTest {}\n", "b/build.gradle": "" });
const one = commandFor({ runner: "gradle", path: "a/src/test/java/demo/CalcTest.java" }, listed, projectApi({ status: "ok", ...manifestModel(listed) })); // status "ok" as discover.ts writes it; without it the model reads as unknown
leg("gradle: a listed module's test file runs only that module's test task", one.cwd === listed && one.args.slice(0, 2).join(" ") === ":a:cleanTest :a:test");
const quoted = repo("quoted", { "Svc/Svc.csproj": lib, "Svc.Tests/Svc.Tests.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup><PackageReference Include=\"Microsoft.NET.Test.Sdk\" /><ProjectReference Include='..\\Svc\\Svc.csproj' /></ItemGroup></Project>" });
leg("dotnet: a reference this cannot read is unknown, so the test project still runs", runs(quoted, "Svc/S.cs") === "Svc.Tests");
const partly = repo("partly", { "settings.gradle": "['a'].each { include it }\n", "a/build.gradle": "", "tools/Package.swift": "let package = Package(name: \"t\", targets: [.testTarget(name: \"T\")])\n", "tools/Tests/T.swift": "" });
leg("a Gradle build that cannot be listed leaves no shorter list of the other packages", manifestModel(partly) === null);

const single = repo("single", { "pom.xml": pom("only"), "src/main/java/O.java": "class O {}" });
leg("one pom.xml reads as before", manifestModel(single) === null);
