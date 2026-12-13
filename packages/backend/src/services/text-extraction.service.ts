import fs from 'fs/promises';
import path from 'path';

import type { RtfDocument, RtfNode } from 'rtf-parser';

import { sheetsToText, slidesToText } from '@/lib/knowledge/office-text';
import { readImageHeader } from '@/lib/utils/image-header';
import {
  ExtractionBusyError,
  extractInChild,
} from '@/lib/utils/isolated-extraction';
import logger from '@/lib/utils/logger';

import { BaseService } from './base.service';

/** The text under one node of a parsed RTF tree, spans in reading order. */
function rtfNodeText(node: RtfNode): string {
  if (typeof node.value === 'string') return node.value;
  return (node.content ?? []).map(rtfNodeText).join('');
}

// Note: This service requires additional packages to be installed:
// npm install tesseract.js pdf-parse mammoth

interface TextExtractionResult {
  success: boolean;
  text?: string;
  confidence?: number;
  error?: string;
  metadata?: Record<string, unknown>;
}

/**
 * The most pixels an image may declare, every frame counted, before
 * tesseract.js decodes it in this process. Takes a 12 MP phone photo and a 5K
 * screenshot.
 */
export const MAX_OCR_PIXELS = 16_000_000;

/** The options every tesseract.js worker is created with. */
export interface OcrWorkerOptions {
  langPath: string;
  cacheMethod: 'none';
  gzip: true;
  logger: () => void;
}

/**
 * The English OCR model ships with the app (the @tesseract.js-data/eng
 * package), so reading text in an image never downloads anything. Left
 * unset, tesseract.js fetches this same file from cdn.jsdelivr.net on first
 * use. It reads `<langPath>/eng.traineddata.gz`; `4.0.0_best_int` is the
 * build its default engine (LSTM only, which `recognize` uses) asks for.
 * `cacheMethod: 'none'` stops it writing a copy into the working directory.
 */
export function ocrWorkerOptions(): OcrWorkerOptions {
  const dataPackage = path.dirname(
    require.resolve('@tesseract.js-data/eng/package.json')
  );
  return {
    langPath: path.join(dataPackage, '4.0.0_best_int'),
    cacheMethod: 'none',
    gzip: true,
    logger: () => {}, // Suppress OCR logs for cleaner output
  };
}

/**
 * Why an image must not be decoded here, judged from its header alone, or
 * `null` when it may be.
 *
 * tesseract.js decodes the whole canvas the image header declares, so a tiny
 * file declaring a huge size can exhaust the process (a 279 KB PNG declaring
 * 16000x16000 grew it by 840 MB).
 *
 * `readImageHeader` reads the size in plain JS, with no decoder, and returns
 * null for anything it cannot vouch for (tesseract also reads BMP and TIFF).
 */
async function whyImageIsUnsafeToDecode(
  filePath: string
): Promise<string | null> {
  const header = readImageHeader(await fs.readFile(filePath));
  if (header === null) return 'This image could not be read';
  if (header.pixels > MAX_OCR_PIXELS) {
    return 'This image is too large to read';
  }
  return null;
}

const PPTX_MIME =
  'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * An uploaded web page's text. A file has no `Content-Type` charset, so the
 * page's own `<meta charset>` decides, and UTF-8 when it names none or names
 * one this runtime does not know. Parsed in the extraction child, as a linked
 * page is (a security fix).
 */
async function htmlFileText(
  buffer: Buffer,
  workspaceId: string
): Promise<string> {
  const head = buffer.subarray(0, 2048).toString('latin1');
  const charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  let html: string;
  try {
    html = new TextDecoder(charset ?? 'utf-8').decode(buffer);
  } catch {
    html = new TextDecoder('utf-8').decode(buffer);
  }
  const page = await extractInChild(
    'html',
    Buffer.from(html, 'utf8'),
    workspaceId
  );
  return page.text;
}

export class TextExtractionService extends BaseService {
  /**
   * Extract text from various file types.
   *
   * `workspaceId` is whose share of the extraction line a PDF, .docx or .xlsx
   * takes (`extractInChild`).
   */
  async extractText(
    filePath: string,
    mimeType: string,
    workspaceId: string
  ): Promise<TextExtractionResult> {
    try {
      // Check if file exists
      await fs.access(filePath);

      switch (mimeType) {
        case 'image/jpeg':
        case 'image/jpg':
        case 'image/png':
        case 'image/gif':
        case 'image/webp':
          return await this.extractFromImage(filePath);

        case 'application/pdf':
          return await this.extractFromPDF(filePath, workspaceId);

        case 'application/msword':
        case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
          return await this.extractFromWord(filePath, workspaceId);

        case 'application/rtf':
        case 'text/rtf':
          return await this.extractFromRTF(filePath);

        case PPTX_MIME:
          return await this.extractFromPptx(filePath, workspaceId);

        case 'application/vnd.ms-powerpoint':
          return await this.extractFromPowerPoint(filePath);

        case 'text/plain':
        case 'text/markdown':
          return await this.extractFromText(filePath);

        case 'text/csv':
          return await this.extractFromCSV(filePath);

        case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
          return await this.extractFromXLSX(filePath, workspaceId);

        default:
          return {
            success: false,
            error: `Text extraction not supported for mime type: ${mimeType}`,
          };
      }
    } catch (error) {
      logger.error('Text extraction error:', error);
      return {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : 'Unknown error during text extraction',
      };
    }
  }

  /**
   * Buffer-based text extraction for uploaded files kept in memory (multer
   * memoryStorage), so nothing is written to the read-only container filesystem.
   * Supports plain text, markdown, CSV, PDF, .docx, .html, .xlsx and .pptx;
   * anything else returns a failed result the caller surfaces as a 400. The
   * file extension is the primary signal, since browser MIME types are
   * unreliable (markdown often arrives as application/octet-stream).
   *
   * PDF, .docx, .xlsx, .pptx and .html are parsed by `extractInChild`, never in
   * this process: a small file can inflate to gigabytes. When its line is full
   * this throws `ExtractionBusyError`, so the upload answers 429, not 400.
   */
  async extractTextFromBuffer(
    buffer: Buffer,
    mimeType: string,
    filename: string,
    workspaceId: string
  ): Promise<TextExtractionResult> {
    const ext = filename.toLowerCase().split('.').pop() ?? '';
    const type = (mimeType || '').toLowerCase();

    try {
      if (
        ['txt', 'md', 'markdown', 'mdc'].includes(ext) ||
        type === 'text/plain' ||
        type === 'text/markdown'
      ) {
        const text = buffer.toString('utf-8').trim();
        return {
          success: true,
          text,
          metadata: { encoding: 'utf-8', size: text.length },
        };
      }

      if (ext === 'csv' || type === 'text/csv') {
        const raw = buffer.toString('utf-8');
        const lines = raw.split('\n').filter((line) => line.trim());
        return {
          success: true,
          text: lines.join('\n').trim(),
          metadata: { type: 'csv', rows: lines.length },
        };
      }

      if (ext === 'pdf' || type === 'application/pdf') {
        const data = await extractInChild('pdf', buffer, workspaceId);
        return {
          success: true,
          text: data.text.trim(),
          metadata: { pages: data.pages },
        };
      }

      if (
        ext === 'docx' ||
        type ===
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      ) {
        // HTML through the page reader, so headings, lists and tables reach
        // the model as Markdown.
        // Both run in the child: the HTML never comes back here.
        const result = await extractInChild('docx', buffer, workspaceId);
        return {
          success: true,
          text: result.text,
          metadata: { type: 'docx', messages: result.messages },
        };
      }

      if (['html', 'htm'].includes(ext) || type === 'text/html') {
        return {
          success: true,
          text: await htmlFileText(buffer, workspaceId),
          metadata: { type: 'html' },
        };
      }

      if (ext === 'xlsx' || type === XLSX_MIME) {
        const { sheets } = await extractInChild('xlsx', buffer, workspaceId);
        return {
          success: true,
          text: sheetsToText(sheets),
          metadata: { type: 'xlsx', sheets: sheets.length },
        };
      }

      if (ext === 'pptx' || type === PPTX_MIME) {
        const { slides } = await extractInChild('pptx', buffer, workspaceId);
        return {
          success: true,
          text: slidesToText(slides),
          metadata: { type: 'pptx', slides: slides.length },
        };
      }

      return {
        success: false,
        error: `Unsupported file type: ${mimeType || ext || 'unknown'}`,
      };
    } catch (error) {
      if (error instanceof ExtractionBusyError) throw error;
      logger.error('Buffer text extraction error:', error);
      return {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : 'Unknown error during text extraction',
      };
    }
  }

  /**
   * Extract text from images using OCR (Tesseract.js)
   * Requires: npm install tesseract.js
   */
  private async extractFromImage(
    filePath: string
  ): Promise<TextExtractionResult> {
    try {
      const refusal = await whyImageIsUnsafeToDecode(filePath);
      if (refusal !== null) {
        logger.warn('Refused to OCR an image', { refusal });
        return { success: false, error: refusal };
      }

      // Loaded on first use: the OCR engine is heavy and most uploads are not images.
      const Tesseract = await import('tesseract.js');

      const {
        data: { text, confidence },
      } = await Tesseract.recognize(filePath, 'eng', ocrWorkerOptions());

      return {
        success: true,
        text: text.trim(),
        confidence: confidence / 100,
        metadata: {
          ocrEngine: 'tesseract.js',
          language: 'eng',
          type: 'image_ocr',
        },
      };
    } catch (error) {
      logger.error('OCR extraction error:', error);
      return {
        success: false,
        error: `OCR extraction failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Extract text from PDF documents using pdf-parse
   * Requires: npm install pdf-parse
   */
  private async extractFromPDF(
    filePath: string,
    workspaceId: string
  ): Promise<TextExtractionResult> {
    try {
      // In a child process, as every PDF is.
      const data = await extractInChild(
        'pdf',
        await fs.readFile(filePath),
        workspaceId
      );

      return {
        success: true,
        text: data.text.trim(),
        metadata: {
          pages: data.pages,
          info: data.info,
        },
      };
    } catch (error) {
      return {
        success: false,
        error: `PDF extraction failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Extract text from Word documents using mammoth
   * Requires: npm install mammoth
   */
  private async extractFromWord(
    filePath: string,
    workspaceId: string
  ): Promise<TextExtractionResult> {
    try {
      // In a child process, as every .docx is.
      const result = await extractInChild(
        'docx',
        await fs.readFile(filePath),
        workspaceId
      );

      return {
        success: true,
        text: result.text,
        metadata: {
          messages: result.messages,
          type: 'docx',
        },
      };
    } catch (error) {
      logger.error('Word document extraction error:', error);
      return {
        success: false,
        error: `Word document extraction failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Extract text from an RTF document: a line per paragraph.
   */
  private async extractFromRTF(
    filePath: string
  ): Promise<TextExtractionResult> {
    try {
      const parseRtf = await import('rtf-parser');
      const rtf = await fs.readFile(filePath, 'utf-8');

      const rtfDoc = await new Promise<RtfDocument>((resolve, reject) => {
        parseRtf.string(rtf, (error, document) =>
          error ? reject(error) : resolve(document)
        );
      });
      const text = rtfDoc.content.map(rtfNodeText).join('\n');

      return {
        success: true,
        text: text.trim(),
        metadata: {
          type: 'rtf',
          encoding: 'rtf',
        },
      };
    } catch (error) {
      logger.error('RTF extraction error:', error);
      return {
        success: false,
        error: `RTF extraction failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /** A .pptx deck's slides and notes, read in a child process like a .docx. */
  private async extractFromPptx(
    filePath: string,
    workspaceId: string
  ): Promise<TextExtractionResult> {
    try {
      const { slides } = await extractInChild(
        'pptx',
        await fs.readFile(filePath),
        workspaceId
      );
      return {
        success: true,
        text: slidesToText(slides),
        metadata: { type: 'pptx', slides: slides.length },
      };
    } catch (error) {
      logger.error('PowerPoint extraction error:', error);
      return {
        success: false,
        error: `PowerPoint extraction failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Extract text from PowerPoint presentations
   * Note: This provides basic support - PowerPoint files are complex
   */
  private async extractFromPowerPoint(
    filePath: string
  ): Promise<TextExtractionResult> {
    try {
      // PowerPoint files are zip archives of XML. This reads no slide text: it
      // returns the file type, name and size.
      const stats = await fs.stat(filePath);

      return {
        success: true,
        text: `[PowerPoint Presentation]\nFilename: ${path.basename(filePath)}\nSize: ${(stats.size / 1024).toFixed(2)} KB\n\nThis is a PowerPoint presentation file. For full text extraction, consider converting to PDF format first.`,
        metadata: {
          type: 'powerpoint',
          size: stats.size,
          note: 'Limited text extraction - convert to PDF for full content access',
        },
      };
    } catch (error) {
      logger.error('PowerPoint extraction error:', error);
      return {
        success: false,
        error: `PowerPoint extraction failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Extract text from plain text files
   */
  private async extractFromText(
    filePath: string
  ): Promise<TextExtractionResult> {
    try {
      const text = await fs.readFile(filePath, 'utf-8');

      return {
        success: true,
        text: text.trim(),
        metadata: {
          encoding: 'utf-8',
          size: text.length,
        },
      };
    } catch (error) {
      return {
        success: false,
        error: `Text file extraction failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Extract text from CSV files
   */
  private async extractFromCSV(
    filePath: string
  ): Promise<TextExtractionResult> {
    try {
      const text = await fs.readFile(filePath, 'utf-8');

      // Convert CSV to readable format
      const lines = text.split('\n').filter((line) => line.trim());
      const formattedText = lines.join('\n');

      return {
        success: true,
        text: formattedText.trim(),
        metadata: {
          encoding: 'utf-8',
          size: text.length,
          rows: lines.length,
          type: 'csv',
        },
      };
    } catch (error) {
      return {
        success: false,
        error: `CSV file extraction failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Extract text from XLSX files using xlsx package
   */
  private async extractFromXLSX(
    filePath: string,
    workspaceId: string
  ): Promise<TextExtractionResult> {
    try {
      // Read in a child process: an .xlsx is a zip too.
      const { sheets } = await extractInChild(
        'xlsx',
        await fs.readFile(filePath),
        workspaceId
      );
      const sheetNames = sheets.map((sheet) => sheet.name);
      const extractedText: string[] = [];

      // Get file stats for metadata
      const stats = await fs.stat(filePath);

      // Process each worksheet
      sheets.forEach(({ name: sheetName, rows: jsonData, csv: csvText }) => {
        if (jsonData.length === 0) return;

        // Detect data type and format accordingly
        const dataType = this.detectXLSXDataType(jsonData);

        extractedText.push(`=== Sheet: ${sheetName} (${dataType}) ===`);

        if (dataType === 'contact_list') {
          // Format as contact list for better LLM understanding
          const formattedContacts = this.formatContactData(jsonData);
          extractedText.push(formattedContacts);
        } else {
          // Default CSV format for other data types
          if (csvText.trim()) {
            extractedText.push(csvText);
          }
        }

        extractedText.push(''); // Add spacing between sheets
      });

      const finalText = extractedText.join('\n').trim();

      if (!finalText) {
        return {
          success: true,
          text: `[XLSX Spreadsheet File]\nFilename: ${path.basename(filePath)}\nSize: ${(stats.size / 1024).toFixed(2)} KB\n\nThe spreadsheet appears to be empty or contains no readable text content.`,
          metadata: {
            size: stats.size,
            type: 'xlsx',
            sheets: sheets.length,
            note: 'Empty or no text content found',
          },
        };
      }

      return {
        success: true,
        text: `[XLSX Spreadsheet Content]\nFilename: ${path.basename(filePath)}\nSheets: ${sheets.length}\nSize: ${(stats.size / 1024).toFixed(2)} KB\n\n${finalText}`,
        metadata: {
          size: stats.size,
          type: 'xlsx',
          sheets: sheets.length,
          sheetNames,
        },
      };
    } catch (error) {
      logger.error('XLSX extraction error:', error);
      return {
        success: false,
        error: `XLSX file extraction failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Detect the type of data in XLSX sheet
   */
  private detectXLSXDataType(jsonData: unknown[][]): string {
    if (jsonData.length < 2) return 'general_data';

    const headers = jsonData[0]?.map((h) => String(h).toLowerCase()) || [];

    // Check for contact list patterns
    const contactPatterns = [
      'name',
      'phone',
      'email',
      'contact',
      'areacode',
      'phonenumber',
    ];
    const hasContactFields = contactPatterns.some((pattern) =>
      headers.some((header) => header.includes(pattern))
    );

    if (hasContactFields) {
      return 'contact_list';
    }

    // Check for task/space patterns
    const taskPatterns = [
      'task',
      'todo',
      'item',
      'action',
      'deadline',
      'priority',
      'status',
    ];
    const hasTaskFields = taskPatterns.some((pattern) =>
      headers.some((header) => header.includes(pattern))
    );

    if (hasTaskFields) {
      return 'task_list';
    }

    return 'general_data';
  }

  /**
   * Format contact data for better LLM understanding
   */
  private formatContactData(jsonData: unknown[][]): string {
    if (jsonData.length < 2) return '';

    const headers = jsonData[0];
    const rows = jsonData.slice(1);

    const formattedContacts: string[] = [];
    formattedContacts.push('CONTACT LIST DATA:');
    formattedContacts.push(
      'This is a contact/phone directory with the following information:'
    );
    formattedContacts.push('');

    // Add headers description
    formattedContacts.push(`Columns: ${headers.join(' | ')}`);
    formattedContacts.push('');

    // Format each contact entry
    rows.forEach((row, index) => {
      if (
        row &&
        row.some(
          (cell) => cell !== null && cell !== undefined && String(cell).trim()
        )
      ) {
        const contactInfo: string[] = [];
        headers.forEach((header, colIndex) => {
          const value = row[colIndex];
          if (value !== null && value !== undefined && String(value).trim()) {
            contactInfo.push(`${header}: ${String(value).trim()}`);
          }
        });

        if (contactInfo.length > 0) {
          formattedContacts.push(
            `Contact ${index + 1}: ${contactInfo.join(', ')}`
          );
        }
      }
    });

    formattedContacts.push('');
    formattedContacts.push(
      'NOTE: This appears to be contact/phone directory data, not task-related information.'
    );

    return formattedContacts.join('\n');
  }
}
