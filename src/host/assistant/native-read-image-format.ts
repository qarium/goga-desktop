export const nativeImageRequestLimit = 32*1024*1024;

const media = new Set(["image/png","image/jpeg","image/gif","image/webp"]);
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// Validate the standard encoding, including padding bits, without allocating
// or decoding a copy of the file. The caller already bounds the request body.
function base64(data:unknown):boolean {
  if (typeof data!=="string" || !data.length || data.length%4!==0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return false;
  if (data.endsWith("==")) return (alphabet.indexOf(data[data.length-3]) & 15)===0;
  if (data.endsWith("=")) return (alphabet.indexOf(data[data.length-2]) & 3)===0;
  return true;
}

export function isNativeReadImageData(mediaType:unknown,data:unknown):boolean {
  return typeof mediaType==="string" && media.has(mediaType) && base64(data);
}
