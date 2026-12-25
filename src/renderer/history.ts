import { ACTIVE_TURN_STATES } from '../shared/types';
import type { ChatItem, Conversation } from './chat';

// Сохранение истории из окна (задача 12). Окно держит разговоры в памяти и
// передаёт главному процессу снимки изменившихся элементов: принятые сообщения,
// завершённые этапы, карточки. Потоковый ответ — не на каждый фрагмент, а не чаще
// раза в 2 с (черновик) и сразу по завершении. Технические проверки управления
// в историю не попадают.

const DRAFT_MS = 2000;
const SKIP = new Set(['check']);

const isDraft = (it: ChatItem) => it.type === 'agent' && ACTIVE_TURN_STATES.includes(it.state);

export class HistorySync {
  private readonly saved = new Map<string, Map<number, ChatItem>>();
  private readonly metas = new Map<string, { title: string; noChanges: boolean }>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly lastDraft = new Map<string, number>();
  private readonly pendingDraft = new Map<string, { conv: string; item: ChatItem; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly isCurrent: (id: string) => boolean) {}

  /** Разговор уже есть в истории (список при запуске) — метаданные не создаются заново. */
  knownMeta(id: string, title: string, noChanges: boolean): void {
    this.metas.set(id, { title, noChanges });
  }

  /** Элементы загружены из истории — они уже сохранены. */
  markLoaded(id: string, items: ChatItem[]): void {
    const m = new Map<number, ChatItem>();
    for (const it of items) m.set(it.id, it);
    this.saved.set(id, m);
  }

  private enqueue(id: string, fn: () => Promise<unknown>): void {
    const prev = this.queues.get(id) ?? Promise.resolve();
    const next = prev.then(fn, fn).catch(() => undefined);
    this.queues.set(id, next);
  }

  /** Сохранить изменения: метаданные и изменившиеся элементы загруженных разговоров. */
  sync(convs: Conversation[], noChanges: (id: string) => boolean): void {
    for (const c of convs) {
      if (c.loaded === false) continue;
      const nc = noChanges(c.id);
      const meta = this.metas.get(c.id);
      if (!meta || meta.title !== c.title || meta.noChanges !== nc) {
        const created = !meta;
        this.metas.set(c.id, { title: c.title, noChanges: nc });
        this.enqueue(c.id, async () => {
          await window.dashboard.historySaveMeta(c.id, { title: c.title, noChanges: nc });
          if (created && this.isCurrent(c.id)) await window.dashboard.historyOpen(c.id);
        });
      }
      const saved = this.saved.get(c.id) ?? new Map<number, ChatItem>();
      this.saved.set(c.id, saved);
      for (const it of c.items) {
        if (SKIP.has(it.type) || saved.get(it.id) === it) continue;
        saved.set(it.id, it);
        const key = `${c.id}:${it.id}`;
        if (isDraft(it)) {
          // Черновик потока — периодически; последний снимок сохраняется по таймеру.
          const last = this.lastDraft.get(key) ?? 0;
          const wait = DRAFT_MS - (Date.now() - last);
          const pend = this.pendingDraft.get(key);
          if (wait > 0) {
            if (pend) pend.item = it;
            else {
              const timer = setTimeout(() => {
                const p = this.pendingDraft.get(key);
                this.pendingDraft.delete(key);
                if (!p) return;
                this.lastDraft.set(key, Date.now());
                this.enqueue(p.conv, () => window.dashboard.historySaveItem(p.conv, p.item));
              }, wait);
              this.pendingDraft.set(key, { conv: c.id, item: it, timer });
            }
            continue;
          }
          this.lastDraft.set(key, Date.now());
        } else {
          // Завершённое состояние — сразу; отложенный черновик больше не нужен.
          const pend = this.pendingDraft.get(key);
          if (pend) {
            clearTimeout(pend.timer);
            this.pendingDraft.delete(key);
          }
        }
        this.enqueue(c.id, () => window.dashboard.historySaveItem(c.id, it));
      }
    }
  }
}
