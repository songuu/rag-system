import {deflateSync} from 'node:zlib';
/** A tiny synthetic PDF. Its text position is known by construction; it is
 * a rendering/coordinate fixture and makes no claim about OCR quality. */
export function coordinatePdfFixture(width=600,height=800) {
  const stream='BT /F1 18 Tf 60 720 Td (Evidence location.) Tj ET';
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  return pdfObjects(objects);
}

/** A compressed 4-million-pixel scan exercises PDF.js's image-size guard. */
export function scanPdfFixture(size=2000) {
  const image=deflateSync(Buffer.alloc(size*size*3,200));
  const drawing='q 600 0 0 800 0 0 cm /Im1 Do Q';
  return pdfObjects([
    '<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>',
    Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${size} /Height ${size} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.length} >>\nstream\n`),image,Buffer.from('\nendstream')]),
    `<< /Length ${Buffer.byteLength(drawing)} >>\nstream\n${drawing}\nendstream`,
  ]);
}

function pdfObjects(objects) {
  const parts=[Buffer.from('%PDF-1.4\n')],offsets=[0];let length=parts[0].length;
  for(const [index,object] of objects.entries()){
    offsets.push(length);const part=Buffer.concat([Buffer.from(`${index+1} 0 obj\n`),Buffer.from(object),Buffer.from('\nendobj\n')]);
    parts.push(part);length+=part.length;
  }
  let tail=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`;
  for(const offset of offsets.slice(1))tail+=String(offset).padStart(10,'0')+' 00000 n \n';
  tail+=`trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`;
  parts.push(Buffer.from(tail));return Buffer.concat(parts);
}
