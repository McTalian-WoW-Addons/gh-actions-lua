import * as core from "@actions/core";
import * as exec from "@actions/exec";
import * as io from "@actions/io";
import * as tc from "@actions/tool-cache";
import * as ch from "@actions/cache";
import { promises as fsp } from "node:fs";
import path from "node:path";
import LUAJIT_REPOS from "./luajit-refs.json" with { type: "json" };

const notice = (msg) => core.notice(`gh-actions-lua: ${msg}`);
const warning = (msg) => core.warning(`gh-actions-lua: ${msg}`);

const BUILD_PREFIX = ".lua-build"; // this is a temporary folder where lua will be built
const LUA_PREFIX = ".lua"; // this is where Lua will be installed

const VERSION_ALIASES = {
  5.1: "5.1.5",
  5.2: "5.2.4",
  5.3: "5.3.6",
  5.4: "5.4.8",
  5.5: "5.5.0",
  luajit: "luajit-2.1",
};

// LuaJIT upstreams delete/never carry tags, so builds are pinned to a commit SHA
// (luajit-refs.json, kept fresh by Renovate) instead of a tag or branch name.
const getLuajitRepo = (luaVersion) => {
  const repo = LUAJIT_REPOS[luaVersion];
  if (!repo) {
    throw new Error(
      `Unsupported LuaJIT version "${luaVersion}". Supported: ${Object.keys(LUAJIT_REPOS).join(", ")}`,
    );
  }
  return repo;
};

// Version string used for cache keys so a SHA bump invalidates old builds.
const resolveCacheVersion = (luaVersion) =>
  luaVersion.startsWith("luajit-")
    ? `${luaVersion}-${getLuajitRepo(luaVersion).sha.slice(0, 12)}`
    : luaVersion;

const isMacOS = () => (process.platform || "").startsWith("darwin");
const isWindows = () => (process.platform || "").startsWith("win32");

const exists = (filename, mode) =>
  fsp.access(filename, mode).then(
    () => true,
    () => false,
  );

// Returns posix path for path.join()
const pathJoin = path.posix.join;

// Returns posix path for process.cwd()
const processCwd = () => {
  return process.cwd().split(path.sep).join(path.posix.sep);
};

async function finish_luajit_install(src, dst, luajit) {
  if (isWindows()) {
    await fsp.copyFile(
      pathJoin(src, "lua51.dll"),
      pathJoin(dst, "bin", "lua51.dll"),
    );
    await fsp.copyFile(
      pathJoin(src, "lua51.dll"),
      pathJoin(dst, "lib", "lua51.dll"),
    );

    await exec.exec(`ln -s ${luajit} lua.exe`, undefined, {
      cwd: pathJoin(dst, "bin"),
    });
  } else {
    await exec.exec(`ln -s ${luajit} lua`, undefined, {
      cwd: pathJoin(dst, "bin"),
    });
  }
}

async function install_luajit(luaInstallPath, luaVersion) {
  const repo = getLuajitRepo(luaVersion);

  const buildPath = path.join(process.env["RUNNER_TEMP"], BUILD_PREFIX);
  const luaCompileFlags = core.getInput("luaCompileFlags");

  // "luajit" or "luajit2"
  const baseDir = repo.url.match(/.*\/(.*)\.git/)[1];
  const srcPath = pathJoin(buildPath, baseDir);

  await io.mkdirP(srcPath);

  // Fetch the pinned commit directly; no tag or branch name has to survive.
  await exec.exec("git init", undefined, { cwd: srcPath });
  await exec.exec(`git remote add origin ${repo.url}`, undefined, {
    cwd: srcPath,
  });
  await exec.exec(`git fetch --depth 1 origin ${repo.sha}`, undefined, {
    cwd: srcPath,
  });
  await exec.exec("git checkout --detach FETCH_HEAD", undefined, {
    cwd: srcPath,
  });

  let finalCompileFlags = "-j";

  if (isMacOS()) {
    finalCompileFlags += " MACOSX_DEPLOYMENT_TARGET=10.15";
  }

  if (luaCompileFlags) {
    finalCompileFlags += ` ${luaCompileFlags}`;
  }

  await exec.exec(`make ${finalCompileFlags}`, undefined, {
    cwd: pathJoin(buildPath, baseDir),
    ...(isWindows() ? { env: { SHELL: "cmd" } } : {}),
  });

  await exec.exec(`make -j install PREFIX="${luaInstallPath}"`, undefined, {
    cwd: pathJoin(buildPath, baseDir),
  });

  await finish_luajit_install(
    pathJoin(buildPath, baseDir, "src"),
    luaInstallPath,
    repo.binary,
  );
}

async function msvc_link(luaExtractPath, linkCmd, outFile, objs) {
  await exec.exec(linkCmd + " /out:" + outFile, objs, {
    cwd: luaExtractPath,
  });

  let manifest = outFile + ".manifest";
  if (await exists(manifest)) {
    await exec.exec(
      "mt /nologo",
      ["-manifest", manifest, "-outputresource:" + outFile],
      {
        cwd: luaExtractPath,
      },
    );
  }
}

async function install_files(dstDir, srcDir, files) {
  await io.mkdirP(dstDir);
  for (let file of files) {
    await fsp.copyFile(
      pathJoin(srcDir, file),
      pathJoin(dstDir, path.posix.basename(file)),
    );
  }
}

async function install_plain_lua_windows(
  luaExtractPath,
  luaInstallPath,
  luaVersion,
) {
  const luaCompileFlags = core.getInput("luaCompileFlags");

  let cl = "cl /nologo /MD /O2 /W3 /c /D_CRT_SECURE_NO_DEPRECATE";

  let objs = {
    lib: [],
    lua: [],
    luac: [],
  };

  let sources = {
    lua: ["lua.c"],
    luac: ["luac.c", "print.c"],
  };

  let src = pathJoin(luaExtractPath, "src");

  await fsp.readdir(src).then(async (files) => {
    for (let file of files) {
      if (file.endsWith(".c")) {
        let mode = sources["lua"].includes(file)
          ? "lua"
          : sources["luac"].includes(file)
            ? "luac"
            : "lib";

        let srcName = pathJoin("src", file);

        let args = mode === "lib" ? ["-DLUA_BUILD_AS_DLL", srcName] : [srcName];

        objs[mode].push(file.replace(".c", ".obj"));

        await exec.exec(cl, args, {
          cwd: luaExtractPath,
        });
      }
    }
  });

  let luaXYZ = luaVersion.split(".");
  let libFile = "lua" + luaXYZ[0] + luaXYZ[1] + ".lib";
  let dllFile = "lua" + luaXYZ[0] + luaXYZ[1] + ".dll";

  objs["lua"] = [...objs["lua"], libFile];
  objs["luac"] = [...objs["luac"], ...objs["lib"]];

  await msvc_link(luaExtractPath, "link /nologo /DLL", dllFile, objs["lib"]);
  await msvc_link(luaExtractPath, "link /nologo", "luac.exe", objs["luac"]);
  await msvc_link(luaExtractPath, "link /nologo", "lua.exe", objs["lua"]);

  const luaHpp = (await exists(pathJoin(src, "lua.hpp")))
    ? "lua.hpp"
    : "../etc/lua.hpp";
  const headers = ["lua.h", "luaconf.h", "lualib.h", "lauxlib.h", luaHpp];

  await install_files(pathJoin(luaInstallPath, "bin"), luaExtractPath, [
    "lua.exe",
    "luac.exe",
    dllFile,
  ]);
  await install_files(pathJoin(luaInstallPath, "lib"), luaExtractPath, [
    dllFile,
    libFile,
  ]);
  await install_files(pathJoin(luaInstallPath, "include"), src, headers);
}

async function install_plain_lua(luaInstallPath, luaVersion) {
  const luaExtractPath = pathJoin(
    process.env["RUNNER_TEMP"],
    BUILD_PREFIX,
    `lua-${luaVersion}`,
  );
  const luaCompileFlags = core.getInput("luaCompileFlags");

  const luaSourceTar = await tc.downloadTool(
    `https://lua.org/ftp/lua-${luaVersion}.tar.gz`,
  );
  await io.mkdirP(luaExtractPath);
  await tc.extractTar(
    luaSourceTar,
    path.join(process.env["RUNNER_TEMP"], BUILD_PREFIX),
  );

  if (isWindows()) {
    return await install_plain_lua_windows(
      luaExtractPath,
      luaInstallPath,
      luaVersion,
    );
  }

  if (isMacOS()) {
    await exec.exec("brew trust aws/tap azure/bicep");
    await exec.exec("brew install readline ncurses");
  } else {
    await exec.exec(
      "sudo apt-get install -q libreadline-dev libncurses-dev",
      undefined,
      {
        env: {
          DEBIAN_FRONTEND: "noninteractive",
          TERM: "linux",
        },
      },
    );
  }

  let finalCompileFlags = `-j ${isMacOS() ? "macosx" : "linux"}`;

  if (luaCompileFlags) {
    finalCompileFlags += ` ${luaCompileFlags}`;
  }

  await exec.exec(`make ${finalCompileFlags}`, undefined, {
    cwd: luaExtractPath,
  });

  await exec.exec(
    `make -j INSTALL_TOP="${luaInstallPath}" install`,
    undefined,
    {
      cwd: luaExtractPath,
    },
  );
}

async function install(luaInstallPath, luaVersion) {
  if (luaVersion.startsWith("luajit-")) {
    return await install_luajit(luaInstallPath, luaVersion);
  }

  return await install_plain_lua(luaInstallPath, luaVersion);
}

const makeCacheKey = (luaVersion, compileFlags) =>
  `lua-${luaVersion}-${process.platform}-${process.arch}${compileFlags ? `-${compileFlags}` : ""}`;

async function main() {
  let luaVersion = core.getInput("luaVersion", { required: true });

  if (VERSION_ALIASES[luaVersion]) {
    luaVersion = VERSION_ALIASES[luaVersion];
  }

  const luaInstallPath = pathJoin(processCwd(), LUA_PREFIX);

  const cacheVersion = resolveCacheVersion(luaVersion);

  let toolCacheDir = tc.find("lua", cacheVersion);

  if (!toolCacheDir) {
    const cacheKey = makeCacheKey(
      cacheVersion,
      core.getInput("luaCompileFlags") || "",
    );
    if (core.getInput("buildCache") == "true") {
      const restoredCache = await ch.restoreCache([luaInstallPath], cacheKey);
      if (restoredCache) {
        notice(`Cache restored: ${restoredCache}`);
      } else {
        notice(`No cache available, clean build`);
      }
    }

    if (!(await exists(luaInstallPath))) {
      await install(luaInstallPath, luaVersion);
      try {
        notice(`Storing into cache: ${cacheKey}`);
        await ch.saveCache([luaInstallPath], cacheKey);
      } catch (e) {
        warning(`Failed to save to cache (continuing anyway): ${e}`);
      }
    }

    toolCacheDir = await tc.cacheDir(luaInstallPath, "lua", cacheVersion);
  }

  // If .lua doesn't exist, symlink it to the tool cache dir
  if (toolCacheDir && !(await exists(luaInstallPath))) {
    await fsp.symlink(toolCacheDir, luaInstallPath);
  }

  core.addPath(pathJoin(luaInstallPath, "bin"));
}

main().catch((err) => {
  core.setFailed(`Failed to install Lua: ${err}`);
});
