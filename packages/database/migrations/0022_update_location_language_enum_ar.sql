UPDATE `settings`
SET `enum` = '["zh","zh-TW","zh-HK","en","ja","ru","ar"]'
WHERE `namespace` = 'location' AND `key` = 'language';
