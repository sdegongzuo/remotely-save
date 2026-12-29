import type { Entity } from "./baseTypes";
import type { FakeFs, WriteFileConditionOptions } from "./fsAll";

export async function copyFolder(
  key: string,
  left: FakeFs,
  right: FakeFs,
  statsLeftOverride?: Entity
) {
  if (!key.endsWith("/")) {
    throw Error(`should not call ${key} in copyFolder`);
  }
  const statsLeft = statsLeftOverride ?? (await left.stat(key));
  const entity = await right.mkdir(key, statsLeft.mtimeCli);
  return {
    entity: entity,
    content: undefined,
  };
}

export async function copyFile(
  key: string,
  left: FakeFs,
  right: FakeFs,
  statsLeftOverride?: Entity,
  writeOptions?: WriteFileConditionOptions
) {
  // console.debug(`copyFile: key=${key}, left=${left.kind}, right=${right.kind}`);
  if (key.endsWith("/")) {
    throw Error(`should not call ${key} in copyFile`);
  }
  const statsLeft = statsLeftOverride ?? (await left.stat(key));
  const content = await left.readFile(key);

  if (
    statsLeft.size !== undefined &&
    statsLeft.size !== 0 &&
    statsLeft.size !== content.byteLength
  ) {
    throw Error(`error copying ${left.kind}=>${right.kind}: size not matched`);
  }

  const mtimeCli = statsLeft.mtimeCli ?? statsLeft.mtimeSvr;
  if (mtimeCli === undefined) {
    throw Error(`error copying ${left.kind}=>${right.kind}, no mtimeCli`);
  }

  // console.debug(`copyFile: about to start right.writeFile`);
  return {
    entity: await right.writeFile(
      key,
      content,
      mtimeCli,
      statsLeft.ctimeCli ?? mtimeCli,
      writeOptions
    ),
    content: content,
  };
}

export async function copyFileOrFolder(
  key: string,
  left: FakeFs,
  right: FakeFs,
  statsLeftOverride?: Entity,
  writeOptions?: WriteFileConditionOptions
) {
  if (key.endsWith("/")) {
    return await copyFolder(key, left, right, statsLeftOverride);
  } else {
    return await copyFile(key, left, right, statsLeftOverride, writeOptions);
  }
}
