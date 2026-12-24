-- Fresh scratch database only. The seed is common to the cold-store test and Electron fixture.
BEGIN;
WITH RECURSIVE numbers(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM numbers WHERE n<59)
INSERT INTO chats (id,sort_order,bot_id,created_at,archived,data)
SELECT 'large-'||n,n,'pip',1700000000000,0,
  json_object('id','large-'||n,'botId','pip','title','Garden '||n,'time',1700000000000,'established',json('true'))
FROM numbers;
WITH RECURSIVE numbers(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM numbers WHERE n<4999)
INSERT INTO messages (chat_id,seq,role,created_at,data)
SELECT id,n,iif(n%2=0,'user','assistant'),1700000000000+n,
  json_object('role',iif(n%2=0,'user','assistant'),'time',1700000000000+n,
    'text',printf('Garden row %04d. ',n)||replace(hex(zeroblob(17)),'0','Mulch the roses. '))
FROM chats CROSS JOIN numbers WHERE id LIKE 'large-%';
WITH RECURSIVE numbers(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM numbers WHERE n<19999)
INSERT INTO runs (id,sort_order,chat_id,status,created_at,finished_at,data)
SELECT 'done-'||n,n,'large-'||(n%60),'Completed',1700000000000-n,1700000000001-n,
  json_object('id','done-'||n,'chatId','large-'||(n%60),'title','Tend the garden','status','Completed',
    'time',1700000000000-n,'finished',1700000000001-n)
FROM numbers;
COMMIT;
