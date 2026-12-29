import { Cipher as CipherRCloneCryptPack } from "@fyears/rclone-crypt";
import { nanoid } from "nanoid";

const ctx: WorkerGlobalScope | undefined =
  typeof self !== "undefined" ? (self as any) : undefined;

const workerNanoID = nanoid();
const cipher = new CipherRCloneCryptPack("base64");

// console.debug(`worker [${workerNanoID}]: cipher created`);

async function encryptNameStr(input: string) {
  const res = await cipher.encryptFileName(input);
  return res;
}

async function decryptNameStr(input: string) {
  return await cipher.decryptFileName(input);
}

async function encryptContentBuf(input: ArrayBuffer) {
  return (await cipher.encryptData(new Uint8Array(input), undefined)).buffer;
}

async function decryptContentBuf(input: ArrayBuffer) {
  return (await cipher.decryptData(new Uint8Array(input))).buffer;
}

ctx?.addEventListener("message", async (event: any) => {
  const port: MessagePort = event.ports[0];
  const {
    action,
    dataKeyBuf,
    nameKeyBuf,
    nameTweakBuf,
    inputName,
    inputNames,
    inputContent,
  } = event.data as {
    action:
      | "prepare"
      | "encryptContent"
      | "decryptContent"
      | "encryptName"
      | "decryptName"
      | "encryptNames"
      | "decryptNames";
    dataKeyBuf?: ArrayBuffer;
    nameKeyBuf?: ArrayBuffer;
    nameTweakBuf?: ArrayBuffer;
    inputName?: string;
    inputNames?: string[];
    inputContent?: ArrayBuffer;
  };

  try {
    if (action === "prepare") {
      try {
        if (
          dataKeyBuf === undefined ||
          nameKeyBuf === undefined ||
          nameTweakBuf === undefined
        ) {
          throw Error(
            `worker [${workerNanoID}]: prepare: internal keys not transferred to worker properly`
          );
        }
        cipher.updateInternalKey(
          new Uint8Array(dataKeyBuf),
          new Uint8Array(nameKeyBuf),
          new Uint8Array(nameTweakBuf)
        );
        port.postMessage({
          status: "ok",
        });
      } catch (error) {
        console.error(error);
        port.postMessage({
          status: "error",
          error: error,
        });
      }
    } else if (action === "encryptName") {
      try {
        if (inputName === undefined) {
          throw Error(
            `worker [${workerNanoID}]: encryptName: internal inputName not transferred to worker properly`
          );
        }
        const outputName = await encryptNameStr(inputName);
        port.postMessage({
          status: "ok",
          outputName: outputName,
        });
      } catch (error) {
        console.error(`worker [${workerNanoID}]: encryptName=${inputName}`);
        console.error(error);
        port.postMessage({
          status: "error",
          error: error,
        });
      }
    } else if (action === "encryptNames") {
      try {
        if (inputNames === undefined) {
          throw Error(
            `worker [${workerNanoID}]: encryptNames: internal inputNames not transferred to worker properly`
          );
        }
        const outputNames: string[] = new Array(inputNames.length);
        for (let i = 0; i < inputNames.length; ++i) {
          outputNames[i] = await encryptNameStr(inputNames[i]);
        }
        port.postMessage({
          status: "ok",
          outputNames: outputNames,
        });
      } catch (error) {
        console.error(`worker [${workerNanoID}]: encryptNames failed`);
        console.error(error);
        port.postMessage({
          status: "error",
          error: error,
        });
      }
    } else if (action === "decryptName") {
      try {
        if (inputName === undefined) {
          throw Error(
            `worker [${workerNanoID}]: decryptName: internal inputName not transferred to worker properly`
          );
        }
        const outputName = await decryptNameStr(inputName);
        port.postMessage({
          status: "ok",
          outputName: outputName,
        });
      } catch (error) {
        console.error(`worker [${workerNanoID}]: decryptName=${inputName}`);
        console.error(error);
        port.postMessage({
          status: "error",
          error: error,
        });
      }
    } else if (action === "decryptNames") {
      try {
        if (inputNames === undefined) {
          throw Error(
            `worker [${workerNanoID}]: decryptNames: internal inputNames not transferred to worker properly`
          );
        }
        const outputNames: string[] = new Array(inputNames.length);
        for (let i = 0; i < inputNames.length; ++i) {
          outputNames[i] = await decryptNameStr(inputNames[i]);
        }
        port.postMessage({
          status: "ok",
          outputNames: outputNames,
        });
      } catch (error) {
        console.error(`worker [${workerNanoID}]: decryptNames failed`);
        console.error(error);
        port.postMessage({
          status: "error",
          error: error,
        });
      }
    } else if (action === "encryptContent") {
      try {
        if (inputContent === undefined) {
          throw Error(
            `worker [${workerNanoID}]: encryptContent: internal inputContent not transferred to worker properly`
          );
        }
        const outputContent = await encryptContentBuf(inputContent);
        port.postMessage(
          {
            status: "ok",
            outputContent: outputContent,
          },
          [outputContent] // on worker side, we don't reuse anything so it's safe to transfer
        );
      } catch (error) {
        console.error(error);
        port.postMessage({
          status: "error",
          error: error,
        });
      }
    } else if (action === "decryptContent") {
      try {
        if (inputContent === undefined) {
          throw Error(
            `worker [${workerNanoID}]: decryptContent: internal inputContent not transferred to worker properly`
          );
        }
        const outputContent = await decryptContentBuf(inputContent);
        port.postMessage(
          {
            status: "ok",
            outputContent: outputContent,
          },
          [outputContent] // on worker side, we don't reuse anything so it's safe to transfer
        );
      } catch (error) {
        console.error(error);
        port.postMessage({
          status: "error",
          error: error,
        });
      }
    } else {
      port.postMessage({
        status: "error",
        error: `worker [${workerNanoID}]: unknown action=${action}`,
      });
    }
  } finally {
    port?.close();
  }
});
