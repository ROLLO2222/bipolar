/**
 * macOS Finder 风格文件与文件夹图标组件（纯内联 SVG + 同源缩略图）。
 *
 * 安全准则：
 * 1. 所有矢量图标均由内联 React SVG 渲染，不依赖任何外网资源；
 * 2. 大图标模式下的图片缩略图仅使用同源 URL `/api/nas/spaces/:id/preview?path=...&v=...`，
 *    并在加载失败时自动回退为精致图片 SVG 图标；
 * 3. 严禁使用任何对象 URL、内联脚本或危险 HTML 注入。
 */
import React, { useId, useState } from 'react';
import type { NasFileEntryDto } from '../../../src/shared/api.js';

export interface NasFileIconProps {
  entry: NasFileEntryDto;
  size?: 'sm' | 'lg';
  spaceId?: number | null;
  className?: string;
}

type DocCategory =
  | 'folder'
  | 'archive'
  | 'image'
  | 'psd'
  | 'ai'
  | 'xd'
  | 'fig'
  | 'sketch'
  | 'pdf'
  | 'spreadsheet'
  | 'word'
  | 'ppt'
  | 'video'
  | 'audio'
  | 'markdown'
  | 'code'
  | 'text'
  | 'generic';

const ARCHIVE_EXTS = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'avif', 'heic', 'tif', 'tiff', 'ico']);
const SPREADSHEET_EXTS = new Set(['xls', 'xlsx', 'xlsm', 'csv', 'tsv', 'numbers', 'ods']);
const WORD_EXTS = new Set(['doc', 'docx', 'rtf', 'pages', 'odt']);
const PPT_EXTS = new Set(['ppt', 'pptx', 'key', 'odp']);
const VIDEO_EXTS = new Set(['mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v', 'flv', 'wmv']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'wma', 'aiff']);
const CODE_EXTS = new Set([
  'json', 'yaml', 'yml', 'xml', 'toml', 'ini', 'env',
  'html', 'htm', 'css', 'scss', 'less',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx',
  'py', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'rb',
  'sh', 'zsh', 'bash', 'sql', 'graphql', 'vue', 'svelte',
]);
const TEXT_EXTS = new Set(['txt', 'log', 'conf', 'cfg', 'license', 'gitignore']);

function extractExt(entry: NasFileEntryDto): string {
  const fromField = (entry.extension || '').trim().toLowerCase().replace(/^\./, '');
  if (fromField) return fromField;
  const name = entry.name || '';
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

function classifyCategory(entry: NasFileEntryDto): DocCategory {
  if (entry.kind === 'dir') return 'folder';
  const ext = extractExt(entry);
  if (ARCHIVE_EXTS.has(ext)) return 'archive';
  if (ext === 'psd' || ext === 'psb') return 'psd';
  if (ext === 'ai' || ext === 'eps') return 'ai';
  if (ext === 'xd') return 'xd';
  if (ext === 'fig') return 'fig';
  if (ext === 'sketch') return 'sketch';
  if (ext === 'pdf') return 'pdf';
  if (SPREADSHEET_EXTS.has(ext)) return 'spreadsheet';
  if (WORD_EXTS.has(ext)) return 'word';
  if (PPT_EXTS.has(ext)) return 'ppt';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (ext === 'md' || ext === 'mdx' || ext === 'markdown') return 'markdown';
  if (IMAGE_EXTS.has(ext) || entry.previewKind === 'image') return 'image';
  if (CODE_EXTS.has(ext)) return 'code';
  if (TEXT_EXTS.has(ext) || entry.previewKind === 'text') return 'text';
  return 'generic';
}

const KIND_LABELS: Record<string, string> = {
  zip: 'ZIP 归档',
  rar: 'RAR 归档',
  '7z': '7Z 归档',
  tar: 'TAR 归档',
  gz: 'GZ 归档',
  tgz: 'TGZ 归档',
  bz2: 'BZ2 归档',
  xz: 'XZ 归档',
  png: 'PNG 图像',
  jpg: 'JPEG 图像',
  jpeg: 'JPEG 图像',
  webp: 'WEBP 图像',
  gif: 'GIF 图像',
  bmp: 'BMP 位图',
  svg: 'SVG 矢量图',
  avif: 'AVIF 图像',
  heic: 'HEIC 图像',
  tif: 'TIFF 图像',
  tiff: 'TIFF 图像',
  ico: '图标文件',
  psd: 'Photoshop 文档',
  psb: 'Photoshop 大文档',
  ai: 'Illustrator 文档',
  eps: 'EPS 矢量图',
  xd: 'Adobe XD 文档',
  fig: 'Figma 设计稿',
  sketch: 'Sketch 设计稿',
  pdf: 'PDF 文稿',
  doc: 'Word 文稿',
  docx: 'Word 文稿',
  rtf: 'RTF 文稿',
  pages: 'Pages 文稿',
  odt: 'ODT 文稿',
  xls: 'Excel 表格',
  xlsx: 'Excel 表格',
  xlsm: 'Excel 宏表格',
  csv: 'CSV 表格',
  tsv: 'TSV 表格',
  numbers: 'Numbers 表格',
  ods: 'ODS 表格',
  ppt: 'PowerPoint 演示',
  pptx: 'PowerPoint 演示',
  key: 'Keynote 演示',
  odp: 'ODP 演示',
  mp4: 'MP4 视频',
  mov: 'MOV 视频',
  mkv: 'MKV 视频',
  avi: 'AVI 视频',
  webm: 'WebM 视频',
  m4v: 'M4V 视频',
  flv: 'FLV 视频',
  wmv: 'WMV 视频',
  mp3: 'MP3 音频',
  wav: 'WAV 音频',
  flac: 'FLAC 无损音频',
  aac: 'AAC 音频',
  m4a: 'M4A 音频',
  ogg: 'OGG 音频',
  wma: 'WMA 音频',
  aiff: 'AIFF 音频',
  md: 'Markdown 文稿',
  mdx: 'MDX 文稿',
  markdown: 'Markdown 文稿',
  txt: '纯文本文稿',
  log: '日志文件',
  json: 'JSON 数据',
  yaml: 'YAML 配置',
  yml: 'YAML 配置',
  xml: 'XML 文档',
  toml: 'TOML 配置',
  ini: '配置文件',
  html: 'HTML 网页',
  htm: 'HTML 网页',
  css: 'CSS 样式表',
  scss: 'SCSS 样式表',
  less: 'LESS 样式表',
  js: 'JavaScript 源码',
  mjs: 'JavaScript 源码',
  cjs: 'JavaScript 源码',
  jsx: 'JSX 组件',
  ts: 'TypeScript 源码',
  mts: 'TypeScript 源码',
  cts: 'TypeScript 源码',
  tsx: 'TSX 组件',
  py: 'Python 源码',
  go: 'Go 源码',
  rs: 'Rust 源码',
  java: 'Java 源码',
  kt: 'Kotlin 源码',
  swift: 'Swift 源码',
  sql: 'SQL 脚本',
  sh: 'Shell 脚本',
  zsh: 'Zsh 脚本',
  bash: 'Bash 脚本',
  vue: 'Vue 组件',
  svelte: 'Svelte 组件',
};

/** 导出中文文件种类名称，用于 Finder 列表视图与底部详情栏 */
export function getFileKindLabel(entry: NasFileEntryDto): string {
  if (entry.kind === 'dir') return '文件夹';
  const ext = extractExt(entry);
  if (ext && KIND_LABELS[ext]) return KIND_LABELS[ext];
  if (entry.previewKind === 'image') return '图像文件';
  if (entry.previewKind === 'text') return '纯文本文稿';
  if (ext) return `${ext.toUpperCase()} 文件`;
  return '文稿';
}

interface BadgeTheme {
  label: string;
  bg: string;
  accent: string;
  fg?: string;
}

function getBadgeTheme(category: DocCategory, ext: string): BadgeTheme {
  const shortExt = (ext || '').toUpperCase().slice(0, 4);
  switch (category) {
    case 'psd':
      return { label: shortExt || 'PSD', bg: '#1B4F9C', accent: '#38BDF8' };
    case 'ai':
      return { label: shortExt || 'AI', bg: '#E66A14', accent: '#FDBA74' };
    case 'xd':
      return { label: 'XD', bg: '#D61F69', accent: '#F472B6' };
    case 'fig':
      return { label: 'FIG', bg: '#7C3AED', accent: '#C4B5FD' };
    case 'sketch':
      return { label: 'SK', bg: '#D97706', accent: '#FCD34D' };
    case 'pdf':
      return { label: 'PDF', bg: '#DC2626', accent: '#FCA5A5' };
    case 'spreadsheet':
      return { label: shortExt === 'NUMBERS' ? 'NUM' : shortExt || 'XLS', bg: '#15803D', accent: '#86EFAC' };
    case 'word':
      return { label: shortExt === 'PAGES' ? 'DOC' : shortExt || 'DOC', bg: '#2563EB', accent: '#93C5FD' };
    case 'ppt':
      return { label: shortExt || 'PPT', bg: '#EA580C', accent: '#FDBA74' };
    case 'video':
      return { label: shortExt || 'VID', bg: '#7C3AED', accent: '#C4B5FD' };
    case 'audio':
      return { label: shortExt || 'AUD', bg: '#DB2777', accent: '#F9A8D4' };
    case 'markdown':
      return { label: 'MD', bg: '#334155', accent: '#38BDF8' };
    case 'code':
      return { label: shortExt || 'CODE', bg: '#0369A1', accent: '#7DD3FC' };
    case 'text':
      return { label: shortExt || 'TXT', bg: '#64748B', accent: '#CBD5E1' };
    case 'image':
      return { label: shortExt || 'IMG', bg: '#0284C7', accent: '#7DD3FC' };
    default:
      return { label: shortExt, bg: '#64748B', accent: '#CBD5E1' };
  }
}

/** 经典 macOS Sonoma/Sequoia 天蓝色立体渐变文件夹 */
function FolderSvg({ uid, size }: { uid: string; size: 'sm' | 'lg' }) {
  const isLg = size === 'lg';
  const dim = isLg ? 62 : 20;
  const h = isLg ? 54 : 18;
  const backGradId = `${uid}-fback`;
  const frontGradId = `${uid}-ffront`;
  const sheenId = `${uid}-fsheen`;

  return (
    <svg
      width={dim}
      height={h}
      viewBox="0 0 64 54"
      fill="none"
      aria-hidden="true"
      className="shrink-0 block"
      style={{
        filter: isLg
          ? 'drop-shadow(0 5px 8px rgba(32, 125, 209, 0.28)) drop-shadow(0 1px 2px rgba(15, 23, 42, 0.14))'
          : 'drop-shadow(0 1px 1.5px rgba(32, 125, 209, 0.24))',
      }}
    >
      <defs>
        <linearGradient id={backGradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#38A7F8" />
          <stop offset="100%" stopColor="#2B92E4" />
        </linearGradient>
        <linearGradient id={frontGradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#6BD0FF" />
          <stop offset="52%" stopColor="#4BC0FC" />
          <stop offset="100%" stopColor="#3EB4F9" />
        </linearGradient>
        <linearGradient id={sheenId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="rgba(255,255,255,0.62)" />
          <stop offset="100%" stopColor="rgba(255,255,255,0)" />
        </linearGradient>
      </defs>
      {/* 背部标签面板 */}
      <path
        d="M3 10.5C3 6.91 5.91 4 9.5 4H22.1C24.02 4 25.84 4.85 27.08 6.32L29.68 9.42C30.48 10.38 31.66 10.94 32.91 10.94H54.5C58.09 10.94 61 13.85 61 17.44V43.5C61 47.09 58.09 50 54.5 50H9.5C5.91 50 3 47.09 3 43.5V10.5Z"
        fill={`url(#${backGradId})`}
      />
      {/* 内部隐约露出的浅色夹层高光 */}
      <rect x="6" y="13.5" width="52" height="5" rx="2.5" fill="rgba(255,255,255,0.38)" />
      {/* 前侧主体圆角面板 */}
      <rect x="3" y="16" width="58" height="34" rx="6.2" fill={`url(#${frontGradId})`} />
      {/* 顶部细微高光线 */}
      <path
        d="M9.2 16.5H54.8C57.6 16.5 59.9 18.4 60.4 21.0C59.8 18.9 57.5 17.4 54.8 17.4H9.2C6.5 17.4 4.2 18.9 3.6 21.0C4.1 18.4 6.4 16.5 9.2 16.5Z"
        fill={`url(#${sheenId})`}
      />
      {/* macOS 底部极浅立体凹槽线 */}
      {isLg ? (
        <>
          <rect x="3" y="42.5" width="58" height="0.9" fill="rgba(20, 108, 194, 0.14)" />
          <rect x="3" y="43.4" width="58" height="0.7" fill="rgba(255, 255, 255, 0.22)" />
        </>
      ) : null}
      {/* 外轮廓柔光描边 */}
      <rect
        x="3.35"
        y="16.35"
        width="57.3"
        height="33.3"
        rx="5.85"
        stroke="rgba(255,255,255,0.32)"
        strokeWidth="0.7"
      />
    </svg>
  );
}

/** 经典 macOS 暖琥珀色纸盒压缩归档图标 */
function ArchiveSvg({ uid, size, ext }: { uid: string; size: 'sm' | 'lg'; ext: string }) {
  const isLg = size === 'lg';
  const dim = isLg ? 58 : 19;
  const boxGradId = `${uid}-box`;
  const sideGradId = `${uid}-boxside`;
  const label = (ext || 'ZIP').toUpperCase().slice(0, 4);

  return (
    <svg
      width={dim}
      height={dim}
      viewBox="0 0 60 60"
      fill="none"
      aria-hidden="true"
      className="shrink-0 block"
      style={{
        filter: isLg
          ? 'drop-shadow(0 4px 7px rgba(146, 86, 26, 0.26)) drop-shadow(0 1px 2px rgba(15, 23, 42, 0.12))'
          : 'drop-shadow(0 1px 1px rgba(146, 86, 26, 0.2))',
      }}
    >
      <defs>
        <linearGradient id={boxGradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#F8D9A8" />
          <stop offset="48%" stopColor="#E6AE63" />
          <stop offset="100%" stopColor="#C98739" />
        </linearGradient>
        <linearGradient id={sideGradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#D69445" />
          <stop offset="100%" stopColor="#B87429" />
        </linearGradient>
      </defs>
      {/* 主体圆角文档盒 */}
      <rect x="10" y="5" width="40" height="50" rx="6" fill={`url(#${boxGradId})`} />
      {/* 顶部封盖高光带 */}
      <rect x="10" y="5" width="40" height="10" rx="5" fill="rgba(255,248,232,0.34)" />
      {/* 中部拉链轨道 */}
      <rect x="26.5" y="5" width="7" height="31" fill={`url(#${sideGradId})`} fillOpacity="0.45" />
      <rect x="29.1" y="5" width="1.8" height="31" fill="#8C5319" fillOpacity="0.55" />
      {/* 拉链齿 */}
      {[8, 12, 16, 20, 24, 28].map((y, idx) => (
        <rect
          key={y}
          x={idx % 2 === 0 ? 27 : 30.2}
          y={y}
          width="2.8"
          height="2"
          rx="0.5"
          fill="#FFF8EC"
          fillOpacity="0.92"
        />
      ))}
      {/* 拉链头 */}
      <rect x="26.8" y="30.5" width="6.4" height="5.4" rx="1.6" fill="#6F4113" />
      <rect x="28.3" y="31.8" width="3.4" height="2.4" rx="0.8" fill="#FDE6BA" />
      {/* 白色扩展名标签 */}
      <rect
        x={isLg ? 14.5 : 15}
        y={isLg ? 38.5 : 39}
        width={isLg ? 31 : 30}
        height={isLg ? 12 : 11}
        rx="3"
        fill="#FFFFFF"
        fillOpacity="0.96"
      />
      {isLg ? (
        <text
          x="30"
          y="47.3"
          textAnchor="middle"
          fontSize="8.8"
          fontWeight="800"
          letterSpacing="0.06em"
          fill="#9A5B1A"
          style={{ fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif' }}
        >
          {label}
        </text>
      ) : (
        <rect x="20" y="43.5" width="20" height="2.6" rx="1.3" fill="#B87429" />
      )}
      <rect x="10.5" y="5.5" width="39" height="49" rx="5.5" stroke="rgba(120, 68, 16, 0.28)" strokeWidth="1" />
    </svg>
  );
}

/** 带折角白色纸页 + 彩色底部徽章文档图标 */
function DocumentSvg({
  uid,
  size,
  category,
  ext,
}: {
  uid: string;
  size: 'sm' | 'lg';
  category: DocCategory;
  ext: string;
}) {
  const isLg = size === 'lg';
  const dim = isLg ? 58 : 20;
  const pageGradId = `${uid}-page`;
  const foldGradId = `${uid}-fold`;
  const skyGradId = `${uid}-sky`;
  const badge = getBadgeTheme(category, ext);

  return (
    <svg
      width={dim}
      height={dim}
      viewBox="0 0 60 60"
      fill="none"
      aria-hidden="true"
      className="shrink-0 block"
      style={{
        filter: isLg
          ? 'drop-shadow(0 4px 8px rgba(15, 23, 42, 0.14)) drop-shadow(0 1px 2px rgba(15, 23, 42, 0.08))'
          : 'drop-shadow(0 1px 1.5px rgba(15, 23, 42, 0.12))',
      }}
    >
      <defs>
        <linearGradient id={pageGradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#F1F5F9" />
        </linearGradient>
        <linearGradient id={foldGradId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#E2E8F0" />
          <stop offset="100%" stopColor="#FFFFFF" />
        </linearGradient>
        <linearGradient id={skyGradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="65%" stopColor="#7DD3FC" />
          <stop offset="100%" stopColor="#FDE68A" />
        </linearGradient>
      </defs>

      {/* 白色折角纸页主体 */}
      <path
        d="M11 8.5C11 6.01 13.01 4 15.5 4H36.8L49 16.2V51.5C49 53.99 46.99 56 44.5 56H15.5C13.01 56 11 53.99 11 51.5V8.5Z"
        fill={`url(#${pageGradId})`}
        stroke="rgba(15, 23, 42, 0.12)"
        strokeWidth="1"
      />
      {/* 折角阴影 */}
      <path d="M36.8 4V16.2H49" fill="rgba(15, 23, 42, 0.06)" />
      {/* 右上折角 */}
      <path
        d="M36.8 4V13.2C36.8 14.86 38.14 16.2 39.8 16.2H49L36.8 4Z"
        fill={`url(#${foldGradId})`}
        stroke="rgba(15, 23, 42, 0.09)"
        strokeWidth="0.7"
      />

      {/* 页面内部装饰元素 */}
      {category === 'image' ? (
        <>
          <rect x="15.5" y="18.5" width="29" height="19.5" rx="2.6" fill={`url(#${skyGradId})`} />
          <circle cx="38.2" cy="24.2" r="3" fill="#FEF08A" />
          <path d="M15.5 34.5L23.5 26.2L30.5 33.2L35.2 28.8L44.5 38H15.5V34.5Z" fill="#0F766E" />
          <path d="M23.5 38L31.2 30.2L44.5 38H23.5Z" fill="#0D9488" fillOpacity="0.82" />
        </>
      ) : category === 'spreadsheet' ? (
        <>
          <rect x="16" y="18" width="28" height="18" rx="2" fill="#ECFDF5" stroke="#86EFAC" strokeWidth="1" />
          <line x1="16" y1="24" x2="44" y2="24" stroke="#16A34A" strokeWidth="1.2" strokeOpacity="0.55" />
          <line x1="16" y1="30" x2="44" y2="30" stroke="#16A34A" strokeWidth="1" strokeOpacity="0.35" />
          <line x1="25.5" y1="18" x2="25.5" y2="36" stroke="#16A34A" strokeWidth="1" strokeOpacity="0.35" />
          <line x1="35" y1="18" x2="35" y2="36" stroke="#16A34A" strokeWidth="1" strokeOpacity="0.35" />
        </>
      ) : category === 'video' ? (
        <>
          <rect x="16" y="18" width="28" height="19" rx="3" fill="#EDE9FE" />
          <circle cx="30" cy="27.5" r="7" fill="#7C3AED" fillOpacity="0.92" />
          <path d="M28.2 24.3L33.5 27.5L28.2 30.7V24.3Z" fill="#FFFFFF" />
        </>
      ) : category === 'audio' ? (
        <>
          {[19, 23.5, 28, 32.5, 37].map((x, i) => {
            const heights = [9, 16, 12, 18, 10];
            const h = heights[i];
            return (
              <rect
                key={x}
                x={x}
                y={27.5 - h / 2}
                width="3"
                height={h}
                rx="1.5"
                fill={i % 2 === 0 ? '#EC4899' : '#DB2777'}
              />
            );
          })}
        </>
      ) : category === 'ppt' ? (
        <>
          <rect x="16" y="18" width="28" height="18" rx="2.2" fill="#FFF7ED" stroke="#FDBA74" strokeWidth="1" />
          <rect x="20.5" y="29" width="4" height="4.5" rx="0.8" fill="#FB923C" />
          <rect x="27" y="25" width="4" height="8.5" rx="0.8" fill="#EA580C" />
          <rect x="33.5" y="21.5" width="4" height="12" rx="0.8" fill="#C2410C" />
        </>
      ) : category === 'psd' || category === 'ai' || category === 'xd' || category === 'fig' || category === 'sketch' ? (
        <>
          <rect x="16" y="17.5" width="28" height="19" rx="2.5" fill={badge.bg} fillOpacity="0.1" />
          <circle cx="25.5" cy="26.5" r="5.5" fill={badge.bg} fillOpacity="0.85" />
          <rect x="28.5" y="23" width="10.5" height="9.5" rx="2" fill={badge.accent} fillOpacity="0.92" />
        </>
      ) : category === 'code' ? (
        <>
          <rect x="16.5" y="18" width="12" height="2.4" rx="1.2" fill="#0284C7" fillOpacity="0.75" />
          <rect x="20" y="23" width="21" height="2.4" rx="1.2" fill="#64748B" fillOpacity="0.55" />
          <rect x="20" y="28" width="16" height="2.4" rx="1.2" fill="#0EA5E9" fillOpacity="0.65" />
          <rect x="16.5" y="33" width="18" height="2.4" rx="1.2" fill="#94A3B8" fillOpacity="0.6" />
        </>
      ) : (
        <>
          <rect x="16.5" y="18" width="17" height="2.6" rx="1.3" fill={badge.bg} fillOpacity="0.48" />
          <rect x="16.5" y="23.5" width="27" height="2.2" rx="1.1" fill="#CBD5E1" />
          <rect x="16.5" y="28.5" width="25" height="2.2" rx="1.1" fill="#CBD5E1" />
          <rect x="16.5" y="33.5" width="19" height="2.2" rx="1.1" fill="#CBD5E1" />
        </>
      )}

      {/* 底部彩色扩展名徽章 */}
      {badge.label ? (
        <>
          <rect
            x="14.5"
            y="41.5"
            width="31"
            height="11.5"
            rx="3.2"
            fill={badge.bg}
          />
          {isLg ? (
            <text
              x="30"
              y="50.1"
              textAnchor="middle"
              fontSize={badge.label.length >= 4 ? '7.5' : '8.8'}
              fontWeight="800"
              letterSpacing="0.04em"
              fill="#FFFFFF"
              style={{ fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif' }}
            >
              {badge.label}
            </text>
          ) : null}
        </>
      ) : null}
    </svg>
  );
}

/** 渲染 macOS Finder 风格的文件/文件夹图标，大图标模式下自动展示图片同源缩略图 */
export function NasFileIcon({ entry, size = 'sm', spaceId = null, className }: NasFileIconProps) {
  const uid = useId().replace(/:/g, '');
  const category = classifyCategory(entry);
  const ext = extractExt(entry);
  const [failedThumbKey, setFailedThumbKey] = useState<string | null>(null);

  if (category === 'folder') {
    return (
      <span className={`inline-flex items-center justify-center shrink-0 ${className ?? ''}`}>
        <FolderSvg uid={uid} size={size} />
      </span>
    );
  }

  // 大图标视图 + 已传入空间 ID + 服务端判定可预览图片时，直接用同源 URL 渲染带白边相框的真实缩略图
  if (size === 'lg' && spaceId !== null && entry.previewKind === 'image') {
    const thumbKey = `${spaceId}:${entry.relativePath}:${entry.mtimeMs}`;
    if (failedThumbKey !== thumbKey) {
      const thumbUrl = `/api/nas/spaces/${spaceId}/preview?path=${encodeURIComponent(entry.relativePath)}&v=${entry.mtimeMs}`;
      return (
        <span
          className={`inline-flex items-center justify-center shrink-0 w-[62px] h-[62px] ${className ?? ''}`}
        >
          <span
            className="inline-flex items-center justify-center p-[3px] rounded-[6px] bg-white max-w-full max-h-full"
            style={{
              border: '1px solid rgba(15, 23, 42, 0.10)',
              boxShadow: '0 4px 10px rgba(15, 23, 42, 0.16), 0 1px 2px rgba(15, 23, 42, 0.08)',
            }}
          >
            <img
              src={thumbUrl}
              alt={entry.name}
              loading="lazy"
              draggable={false}
              className="block max-w-[54px] max-h-[54px] w-auto h-auto object-contain rounded-[3px]"
              onError={() => setFailedThumbKey(thumbKey)}
            />
          </span>
        </span>
      );
    }
  }

  if (category === 'archive') {
    return (
      <span className={`inline-flex items-center justify-center shrink-0 ${className ?? ''}`}>
        <ArchiveSvg uid={uid} size={size} ext={ext} />
      </span>
    );
  }

  return (
    <span className={`inline-flex items-center justify-center shrink-0 ${className ?? ''}`}>
      <DocumentSvg uid={uid} size={size} category={category} ext={ext} />
    </span>
  );
}
