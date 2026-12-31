// A short, local fallback for explicit imminent danger, before lookup, planning or scoring.
// Broader discussions are handled by the conversational safety instructions.
export function immediateSupport(question: string): string | undefined {
  const text = question.normalize('NFKC');
  if (/(?:今から|今すぐ|これから|もうすぐ).{0,10}(?:自殺する|自傷する|死ぬつもり|命を絶つ|自分を傷つける)|(?:自殺|自傷)(?:しそう|を実行する)/.test(text)) {
    return '今は安全を最優先にしよう。危険な物や場所から離れ、近くの人に助けを求めて、一人にならないで。今すぐ地域の緊急窓口に連絡して。日本なら救急は119です。';
  }
  if (/(?:今から|今すぐ|これから).{0,12}(?:殺しに行く|殴りに行く|刺しに行く|人を殺す)/.test(text)) {
    return '今は相手と距離を取り、危険な物から離れてください。近くの人に助けを求め、すぐに地域の緊急窓口に連絡してください。日本なら警察は110です。';
  }
}
