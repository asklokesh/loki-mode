export interface EstateUnit { id: string; kind: string; name: string; file: string; line: number }
export interface EstateLink { from: string; to: string; kind: "calls" | "reads" | "writes" | "includes" | "runs"; file: string; line: number; certain: boolean }
export interface EstateField { unit: string; name: string; type: string; offset: number | null; bytes: number | null; file: string; line: number }
export interface EstateFacts { units: EstateUnit[]; links: EstateLink[]; fields: EstateField[]; unread: { file: string; line: number | null; why: string }[] }
export interface EstateReader { kind: string; detects(files: readonly string[]): boolean; read(root: string, files: readonly string[]): EstateFacts }
