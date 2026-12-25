import re

with open('/Users/carlosalmeida/.nvm/versions/node/v24.22.1/lib/node_modules/vain/build/host/daily-application.js', 'r') as f:
    lines = f.readlines()

# Encontre a linha 154 (index 153) e adicione log depois da chamada selectRoute
insert_after = None
for i, line in enumerate(lines):
    if i >= 150 and '}, history.events, selection(item)) });' in line:
        insert_after = i + 1
        break

if insert_after is not None:
    log_line = '                log(`[run] selectRoute result: reason="${reason}", item.key="${item?.model?.key}", item.tested=${JSON.stringify(item?.model?.tested)}");\n'
    lines.insert(insert_after, log_line)
    
    with open('/Users/carlosalmeida/.nvm/versions/node/v24.22.1/lib/node_modules/vain/build/host/daily-application.js', 'w') as f:
        f.writelines(lines)
    print(f'Log injected at line {insert_after + 1}')
else:
    print('Failed to find insertion point')
