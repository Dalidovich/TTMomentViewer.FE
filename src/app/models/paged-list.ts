export interface PagedList<T> {
  items: T[];
  totalCount: number | null;
  nextPage: number;
  loading: boolean;
  failed: boolean;
  completed: boolean;
}
