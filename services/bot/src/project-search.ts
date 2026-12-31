import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { QuestNode } from '@gaasify/contracts/quest';

type Project = Pick<QuestNode, 'id' | 'title'>;
const normalized = (value: string) => value.normalize('NFKC').toLowerCase().trim();

export function projectChoices(projects: Project[], input: string) {
  const term = normalized(input);
  const titles = new Set<string>();
  const repeated = new Set<string>();
  for (const project of projects) {
    const title = normalized(project.title);
    if (titles.has(title)) repeated.add(title);
    titles.add(title);
  }
  return projects.filter(p => normalized(p.title).includes(term))
    .sort((a, b) => Number(normalized(b.title).startsWith(term)) - Number(normalized(a.title).startsWith(term)) ||
      a.title.localeCompare(b.title, 'ja') || a.id.localeCompare(b.id))
    .slice(0, 25)
    .map(p => {
      const suffix = repeated.has(normalized(p.title)) ? ' · ' + p.id.slice(0, 6) : '';
      return { name: Array.from(p.title).slice(0, 100 - suffix.length).join('') + suffix, value: p.id };
    });
}

// Autocomplete has a three-second deadline and cannot use the deferred command queue.
export async function searchProjects(client: DynamoDBDocumentClient, table: string, owner: string, input: string) {
  const projects: Project[] = [];
  const abortSignal = AbortSignal.timeout(1700);
  let cursor: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new QueryCommand({
      TableName: table, Select: 'SPECIFIC_ATTRIBUTES', ConsistentRead: true,
      KeyConditionExpression: 'pk = :owner AND begins_with(sk, :prefix)',
      FilterExpression: '#v.#kind = :kind AND #v.#phase <> :cancelled',
      ProjectionExpression: '#v.#id, #v.#title',
      ExpressionAttributeNames: { '#v': 'value', '#kind': 'kind', '#phase': 'phase', '#id': 'id', '#title': 'title' },
      ExpressionAttributeValues: { ':owner': owner, ':prefix': 'QUEST#', ':kind': 'project', ':cancelled': 'cancelled' },
      ...(cursor ? { ExclusiveStartKey: cursor } : {}),
    }), { abortSignal });
    for (const item of page.Items ?? []) {
      const project = item.value as Project;
      if (project && /^[a-f0-9]{32}$/.test(project.id) && typeof project.title === 'string' && project.title.trim()) projects.push(project);
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  return projectChoices(projects, input);
}
