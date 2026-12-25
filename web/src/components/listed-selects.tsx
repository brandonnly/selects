import type { Select } from "@selects/server";

export function ListedSelects({ selects, onOpen }: { selects: Select[]; onOpen: (select: Select) => void }) {
  return (
    <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4">
      {selects.map((select) => (
        <li key={select.id}>
          <button
            type="button"
            className="block aspect-[4/5] w-full overflow-hidden bg-muted"
            title={select.fileName}
            onClick={() => onOpen(select)}
          >
            <img
              className="size-full object-cover"
              alt={select.fileName}
              loading="lazy"
              src={`/api/selects/${select.id}/thumbnail`}
            />
          </button>
        </li>
      ))}
    </ul>
  );
}
