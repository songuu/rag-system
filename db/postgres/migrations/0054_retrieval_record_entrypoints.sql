-- Extend the immutable metadata row without rewriting original search history.
-- A run UUID is a server-issued grouping identity, never a dataset/case label.
alter table public.retrieval_records add column eval_run_id uuid;
alter table public.retrieval_records
  drop constraint retrieval_records_entrypoint_check,
  drop constraint retrieval_records_code_check,
  drop constraint retrieval_records_terminal;

alter table public.retrieval_records
  add constraint retrieval_records_entrypoint check(
    (entrypoint='search' and code in ('SEARCH_OK','SEARCH_FAILED','SEARCH_TIMEOUT','SEARCH_CANCELLED','SEARCH_CONFIGURATION_UNAVAILABLE','SEARCH_REJECTED'))
    or (entrypoint='ask' and code in ('ASK_OK','ASK_FAILED','ASK_TIMEOUT','ASK_CANCELLED'))
    or (entrypoint='eval' and code in ('EVAL_OK','EVAL_FAILED','EVAL_TIMEOUT','EVAL_CANCELLED'))),
  add constraint retrieval_records_eval_run check(
    (entrypoint='eval' and eval_run_id is not null
      and eval_run_id::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
    or (entrypoint in ('search','ask') and eval_run_id is null)),
  add constraint retrieval_records_terminal check(
    (terminal='succeeded' and code in ('SEARCH_OK','ASK_OK','EVAL_OK') and result_count is not null)
    or (terminal='failed' and code in ('SEARCH_FAILED','SEARCH_CONFIGURATION_UNAVAILABLE','SEARCH_REJECTED','ASK_FAILED','EVAL_FAILED') and result_count is null)
    or (terminal='timed-out' and code in ('SEARCH_TIMEOUT','ASK_TIMEOUT','EVAL_TIMEOUT') and result_count is null)
    or (terminal='cancelled' and code in ('SEARCH_CANCELLED','ASK_CANCELLED','EVAL_CANCELLED') and result_count is null));
