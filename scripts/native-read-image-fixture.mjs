import { randomBytes } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";

// Use new pixels per tool call so the upstream cannot pass by returning an earlier
// payload. An incompressible screenshot-sized PNG exercises the actual native
// Read transport; a one-pixel PNG alone never crosses the old ACP frame limit.
export const fixtureWidth=1248, fixtureHeight=928;
export function fixturePNG(large=false, marker){
  const chunk=(name,bytes)=>{
    const type=Buffer.from(name), data=Buffer.concat([type,bytes]);
    const len=Buffer.alloc(4), crc=Buffer.alloc(4);
    len.writeUInt32BE(bytes.length); crc.writeUInt32BE(crc32(data));
    return Buffer.concat([len,data,crc]);
  };
  const width=large?fixtureWidth:1,height=large?fixtureHeight:1,stride=width*4+1;
  const header=Buffer.alloc(13);
  header.writeUInt32BE(width,0);header.writeUInt32BE(height,4);header[8]=8;header[9]=6;
  const pixels=randomBytes(stride*height);
  for(let row=0;row<height;row++)pixels[row*stride]=0; // PNG filter: None
  if(large){
    for(let y=0;y<height;y++)for(let x=0;x<width;x++){
      const start=y*stride+1+x*4;
      pixels[start+3]=255;
      if(marker && y<24 && x<16*16)pixels.fill(marker[x>>4]&1?235:20,start,start+3);
    }
  }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a","hex"),chunk("IHDR",header),
    chunk("IDAT",deflateSync(pixels)),chunk("IEND",Buffer.alloc(0))]);
}
