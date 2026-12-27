/** 列表第一次就没有读到。不能显示“暂无……”：看起来像是内容没了 */
export function LoadFailed({ title, note, onRetry }: { title: string; note: string; onRetry: () => void }) {
  return (
    <div className="empty-state load-failed" role="status">
      <div>
        <strong>{title}</strong>
        <span>{note}</span>
        <button className="button" type="button" onClick={onRetry}>重新加载</button>
      </div>
    </div>
  );
}
