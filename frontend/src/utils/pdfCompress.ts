import type { PDFDocument } from 'pdf-lib';

export const DIGITAL_SIGNATURE_ERROR_MESSAGE =
  'This PDF contains a digital signature. Re-saving it would invalidate the signature—please upload chapters separately or export an unsigned copy.';

/** Detect PDF digital signatures in the catalog, AcroForm fields, or indirect signature dictionaries. */
export async function hasPdfDigitalSignature(pdfDoc: PDFDocument): Promise<boolean> {
  const { PDFAcroSignature, PDFDict, PDFName, PDFNull, PDFNumber } = await import('pdf-lib');

  const sigName = PDFName.of('Sig');
  const ftName = PDFName.of('FT');
  const vName = PDFName.of('V');
  const typeName = PDFName.of('Type');
  const byteRangeName = PDFName.of('ByteRange');
  const sigFlagsName = PDFName.of('SigFlags');
  const permsName = PDFName.of('Perms');

  const perms = pdfDoc.catalog.lookup(permsName);
  if (
    perms instanceof PDFDict &&
    (perms.has(PDFName.of('DocMDP')) || perms.has(PDFName.of('UR3')) || perms.has(PDFName.of('UR')))
  ) {
    return true;
  }

  const acroForm = pdfDoc.catalog.getAcroForm();
  if (acroForm) {
    const sigFlags = acroForm.dict.lookup(sigFlagsName);
    if (sigFlags instanceof PDFNumber && sigFlags.asNumber() > 0) {
      return true;
    }
    for (const [field] of acroForm.getAllFields()) {
      const value = field.dict.lookup(vName);
      const isSigField = field instanceof PDFAcroSignature || field.dict.lookup(ftName) === sigName;
      if (isSigField && value !== undefined && value !== PDFNull) {
        return true;
      }
      if (value instanceof PDFDict && (value.lookup(typeName) === sigName || value.has(byteRangeName))) {
        return true;
      }
    }
  }

  for (const [, obj] of pdfDoc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict) {
      if (obj.lookup(typeName) === sigName || obj.has(byteRangeName)) {
        return true;
      }
    }
  }

  return false;
}

/** Pack PDF objects into compressed streams while preserving the original page contents. */
export async function compressPdfLossless(
  file: File,
): Promise<{ file: File; originalBytes: number; compressedBytes: number }> {
  const { PDFDocument } = await import('pdf-lib');
  const pdf = await PDFDocument.load(await file.arrayBuffer(), {
    ignoreEncryption: true,
    updateMetadata: false,
  });
  if (pdf.isEncrypted) {
    throw new Error('This PDF is encrypted. Unlock it before trying compression.');
  }
  if (await hasPdfDigitalSignature(pdf)) {
    throw new Error(DIGITAL_SIGNATURE_ERROR_MESSAGE);
  }

  const bytes = await pdf.save({ useObjectStreams: true, addDefaultPage: false });
  const compressed = new File([new Uint8Array(bytes)], file.name, {
    type: 'application/pdf',
    lastModified: file.lastModified,
  });
  return { file: compressed, originalBytes: file.size, compressedBytes: compressed.size };
}
