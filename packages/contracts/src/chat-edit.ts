export interface ChatEdit {
  type: 'record' | 'quest' | 'complete';
  target: number;
  title: string | null;
  value: number | null;
  note: string | null;
  date: string | null;
  report: string | null;
}

export interface ChatAddition {
  category: 'meal' | 'exercise' | 'delivery' | 'purchase' | 'payment' | 'custom';
  title: string;
  value: number | null;
  currency: string;
  date: string | null;
  minutes: number | null;
  mets: number | null;
  explanation: string | null;
}

export interface ChatPreview {
  id: string;
  text: string;
}

export interface ChatTarget {
  target: number;
  kind: string;
  title: string;
  date: string | null;
  value?: number | null;
  currency?: string;
  project?: string;
}
