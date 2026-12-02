export interface LibraryFolder {
  id: string
  name: string
  parent_id: string | null
  is_system: boolean
  document_count: number
}

export interface LibraryDocument {
  code: string
  file_name: string
  pages: number
  atomic_count: number
  folder_id: string
  status: string
  progress: number
  stage: string
  parsed_at: string
  entity_count: number
  relation_count: number
  error: string
  size_bytes: number
  created_at: string
}

export interface AnalysisFact {
  atomic_id: string
  fact: string
  kind: string
  ordinal: number
  page: number
  source: string
}

export interface AnalysisEntity {
  id: string
  name: string
  type: string
  description: string
}

export interface AnalysisRelation {
  subject: string
  relation: string
  object: string
  definition: string
  triple_id: string
}

export interface AnalysisPayload {
  document: LibraryDocument
  facts: AnalysisFact[]
  entities: AnalysisEntity[]
  relations: AnalysisRelation[]
}

export interface AnalysisSummary {
  documents: number
  ready: number
  parsing: number
  pending: number
  error: number
  atomic_knowledge: number
  entities: number
  relations: number
  triples: number
}

export type DocumentPreview =
  | { kind: 'pdf' }
  | { kind: 'docx'; paragraphs: string[] }
  | { kind: 'xlsx'; sheets: Array<{ name: string; rows: string[][] }> }
  | { kind: 'unsupported'; reason: string }

export class ApiRequestError extends Error {
  status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiRequestError'
    this.status = status
  }
}

const BASE = '/api/library/folders'

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string }
  if (!res.ok) throw new ApiRequestError(data.error || `HTTP ${res.status}`, res.status)
  return data as T
}

export async function fetchFolders(): Promise<LibraryFolder[]> {
  const data = await request<{ folders: LibraryFolder[] }>(BASE)
  return data.folders ?? []
}

export async function fetchDocuments(folderId: string): Promise<LibraryDocument[]> {
  const query = folderId === 'all' ? '' : `?folderId=${encodeURIComponent(folderId)}`
  const data = await request<{ documents: LibraryDocument[] }>(`/api/library/documents${query}`)
  return data.documents ?? []
}

export async function deleteDocument(code: string): Promise<LibraryDocument[]> {
  const data = await request<{ documents: LibraryDocument[] }>(
    `/api/library/documents/${encodeURIComponent(code)}`,
    { method: 'DELETE' },
  )
  return data.documents ?? []
}

export async function moveDocument(
  code: string,
  folderId: string,
): Promise<LibraryDocument[]> {
  const data = await request<{ documents: LibraryDocument[] }>(
    `/api/library/documents/${encodeURIComponent(code)}`,
    { method: 'PATCH', body: JSON.stringify({ folderId }) },
  )
  return data.documents ?? []
}

export async function fetchPreview(code: string): Promise<DocumentPreview> {
  const data = await request<{ preview: DocumentPreview }>(
    `/api/library/documents/${encodeURIComponent(code)}/preview`,
  )
  return data.preview
}

export async function startDocumentParse(code: string): Promise<boolean> {
  const data = await request<{ started: boolean }>(
    `/api/library/documents/${encodeURIComponent(code)}/parse`,
    { method: 'POST' },
  )
  return Boolean(data.started)
}

export async function deleteDocumentAnalysis(code: string): Promise<LibraryDocument[]> {
  const data = await request<{ documents: LibraryDocument[] }>(
    `/api/library/documents/${encodeURIComponent(code)}/analysis`,
    { method: 'DELETE' },
  )
  return data.documents ?? []
}

export interface DeleteAnalysisBatchResult {
  deleted: string[]
  skipped: string[]
  count: number
  documents: LibraryDocument[]
}

export async function deleteAnalysisBatch(
  codes: string[],
): Promise<DeleteAnalysisBatchResult> {
  return request<DeleteAnalysisBatchResult>('/api/library/analysis/delete-batch', {
    method: 'POST',
    body: JSON.stringify({ codes }),
  })
}

export interface ParseBatchResult {
  started: boolean
  count: number
  codes: string[]
}

export async function startParseBatch(codes: string[]): Promise<ParseBatchResult> {
  return request<ParseBatchResult>('/api/library/parse-batch', {
    method: 'POST',
    body: JSON.stringify({ codes }),
  })
}

export async function fetchDocumentAnalysis(code: string): Promise<AnalysisPayload> {
  return request<AnalysisPayload>(
    `/api/library/documents/${encodeURIComponent(code)}/analysis`,
  )
}

export async function fetchAnalysisSummary(): Promise<AnalysisSummary> {
  const data = await request<{ summary: AnalysisSummary }>('/api/library/analysis/summary')
  return data.summary
}

export function documentFileUrl(code: string, download = false): string {
  return `/api/library/documents/${encodeURIComponent(code)}/file${download ? '?download=1' : ''}`
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('文件读取失败'))
    reader.onload = () => {
      const result = String(reader.result ?? '')
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.readAsDataURL(file)
  })
}

export async function uploadDocument(
  file: File,
  folderId: string,
  replace = false,
): Promise<LibraryDocument[]> {
  const dataBase64 = await fileToBase64(file)
  const data = await request<{ documents: LibraryDocument[] }>('/api/library/documents', {
    method: 'POST',
    body: JSON.stringify({ fileName: file.name, folderId, dataBase64, replace }),
  })
  return data.documents ?? []
}

export async function createFolder(name: string, parentId: string | null): Promise<LibraryFolder[]> {
  const data = await request<{ folders: LibraryFolder[] }>(BASE, {
    method: 'POST',
    body: JSON.stringify({ name, parentId }),
  })
  return data.folders ?? []
}

export async function renameFolder(id: string, name: string): Promise<LibraryFolder[]> {
  const data = await request<{ folders: LibraryFolder[] }>(`${BASE}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  })
  return data.folders ?? []
}

export async function moveFolder(id: string, parentId: string | null): Promise<LibraryFolder[]> {
  const data = await request<{ folders: LibraryFolder[] }>(`${BASE}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ parentId }),
  })
  return data.folders ?? []
}

export async function deleteFolder(id: string): Promise<LibraryFolder[]> {
  const data = await request<{ folders: LibraryFolder[] }>(`${BASE}/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
  return data.folders ?? []
}
