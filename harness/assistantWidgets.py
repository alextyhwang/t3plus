"""Browser checks of synthetic widget data. No T3 session or service writes.
Run node harness/assistantWidgets.mjs first, then this script.
"""
from pathlib import Path
import json
from playwright.sync_api import sync_playwright, expect

out = Path(__file__).resolve().parent / 'out' / 'assistant-widgets'
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width': 440, 'height': 780}, device_scale_factor=2, timezone_id='America/New_York')
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto((out / 'index.html').as_uri())
    page.wait_for_load_state('networkidle')
    expect(page.locator('.t3plus-info-event')).to_have_count(2)
    expect(page.locator('[data-task-category]')).to_have_count(0)
    expect(page.locator('form, input, [type=submit]')).to_have_count(0)
    link = page.locator('.t3plus-task-source').first
    assert len(link.get_attribute('href')) > 240
    assert link.inner_text() == 'Course portal'
    page.screenshot(path=str(out / 'default.png'))

    options = page.locator('[data-task-options]').first
    options.focus()
    page.keyboard.press('Enter')
    category = page.locator('[data-task-category]')
    expect(category).to_be_focused()
    category.select_option('personal')
    expect(page.locator('[data-task-complete]').first).to_be_disabled()
    expect(page.locator('[data-task-complete]').nth(1)).to_be_enabled()
    page.evaluate('window.finish(false)')
    expect(page.locator('.t3plus-tasks-message')).to_contain_text('Could not save')
    page.keyboard.press('Escape')
    expect(page.locator('[data-task-options]').first).to_be_focused()
    expect(page.locator('[data-task-category]')).to_have_count(0)

    page.evaluate('window.setTasks("ready")')
    live = page.locator('.t3plus-task:not([data-exit])')
    expect(live).to_have_count(18)
    # Check-off: the row leaves at once, focus moves on, and a failure brings it back.
    check = page.get_by_role('checkbox').first
    check.focus()
    page.keyboard.press('Space')
    expect(live).to_have_count(17)
    expect(page.locator('.t3plus-tasks-count')).to_have_text('17')
    expect(page.get_by_role('checkbox').first).to_be_focused()
    assert page.evaluate('calls.filter(c => c.kind === "complete").length') == 1
    page.evaluate('window.finish(false)')
    expect(live).to_have_count(18)
    expect(page.locator('.t3plus-tasks-toast')).to_have_count(0)
    page.wait_for_timeout(700)
    # Success: an Undo toast, and Undo reopens the row.
    page.get_by_role('checkbox').first.click()
    page.wait_for_timeout(260)
    page.screenshot(path=str(out / 'complete-strike.png'))
    page.evaluate('window.finish()')
    expect(page.locator('.t3plus-tasks-toast')).to_contain_text('Done')
    expect(page.locator('[data-task-filter="done"]')).to_have_text('Done 6')
    page.wait_for_timeout(700)
    expect(page.locator('.t3plus-tasks-list > [data-exit]')).to_have_count(0)
    page.screenshot(path=str(out / 'undo-toast.png'))
    page.get_by_role('button', name='Undo: reopen', exact=False).click()
    page.evaluate('window.finish()')
    expect(page.locator('.t3plus-tasks-toast')).to_have_count(0)
    expect(live).to_have_count(18)
    # Tomorrow keeps the row, closes the menu and returns focus to its options button.
    page.locator('[data-task-options]').first.click()
    page.wait_for_timeout(250)
    page.screenshot(path=str(out / 'options.png'))
    page.locator('[data-task-tomorrow]').click()
    page.evaluate('window.finish()')
    expect(page.locator('.t3plus-task-editor')).to_have_count(0)
    expect(page.locator('[data-task-options]').first).to_be_focused()
    expect(page.locator('.t3plus-task-meta').first).to_have_text('Due tomorrow')
    expect(live).to_have_count(18)
    # Work on this: Starting while queued; Open thread with the agent's T3 status.
    work = page.locator('.t3plus-task-work')
    expect(page.locator('[data-task-open-thread="thread-1"]')).to_contain_text('Needs you')
    expect(page.locator('[data-task-open-thread="thread-5"]')).to_contain_text('Working')
    expect(page.locator('.t3plus-task-work[data-status="starting"]')).to_be_disabled()
    page.locator('[data-task-open-thread="thread-1"]').click()
    assert page.evaluate('calls.at(-1)') == {'kind': 'open-thread', 'id': 'thread-1'}
    page.locator('[data-task-row="task-0"] [data-task-options]').click()
    page.wait_for_timeout(250)
    page.locator('[data-task-row="task-0"]').screenshot(path=str(out / 'work-menu.png'))
    page.locator('[data-task-row="task-0"] [data-task-run]').click()
    page.evaluate('window.finish()')
    expect(page.locator('.t3plus-task-editor')).to_have_count(0)
    expect(page.locator('[data-task-row="task-0"] .t3plus-task-work')).to_have_text('Starting')
    page.locator('[data-task-row="task-1"]').scroll_into_view_if_needed()
    page.wait_for_timeout(300)
    page.locator('.t3plus-tasks').screenshot(path=str(out / 'work.png'))
    # Dismiss sits next to Category; MyCourses rows have no checkbox.
    expect(page.locator('.t3plus-task-lock')).to_have_count(2)
    # Homework: a labeled book on the due line instead of the MyCourses chip and note.
    expect(page.get_by_role('link', name='Homework', exact=False)).to_have_count(2)
    expect(page.locator('.t3plus-task-source', has_text='MyCourses')).to_have_count(0)
    expect(page.get_by_text('MyCourses checks this off')).to_have_count(0)
    expect(page.locator('[data-task-row="task-3"] .t3plus-task-meta')).to_have_text('Due in 5h')
    page.locator('[data-task-row="task-3"]').scroll_into_view_if_needed()
    page.wait_for_timeout(250)
    page.locator('.t3plus-tasks').screenshot(path=str(out / 'homework.png'))
    page.locator('[data-task-options]').nth(1).click()
    page.locator('[data-task-dismiss]').click()
    page.evaluate('window.finish()')
    expect(live).to_have_count(17)
    expect(page.locator('.t3plus-tasks-toast')).to_contain_text('Dismissed')
    # Date ranges: overdue first, undated only in All.
    page.get_by_role('button', name='Today', exact=True).click()
    expect(page.locator('.t3plus-task-category-name').first).to_have_text('Overdue')
    expect(page.locator('[data-task-show-all]')).to_contain_text('without a due date')
    page.get_by_role('button', name='Week', exact=True).click()
    page.wait_for_timeout(500)
    page.screenshot(path=str(out / 'week.png'))
    page.locator('[data-task-filter="done"]').click()
    expect(page.locator('.t3plus-task-closed[data-closed="dismissed"]')).to_have_count(3)
    page.wait_for_timeout(500)
    page.screenshot(path=str(out / 'done.png'))
    page.locator('[data-task-reopen]').first.click()
    page.evaluate('window.finish()')
    page.get_by_role('button', name='All', exact=True).click()
    page.evaluate('window.setTasks("ready")')

    page.get_by_role('button', name='Next day', exact=True).focus()
    page.keyboard.press('Enter')
    expect(page.locator('.t3plus-info-event')).to_have_count(1)
    expect(page.locator('.t3plus-info-event')).to_have_text('Planning day')
    expect(page.locator('.t3plus-info-date time')).to_have_attribute('datetime', '2026-11-17')
    expect(page.locator('.t3plus-info-date')).to_have_attribute('aria-label', 'Tuesday, Nov 17, open calendar')
    expect(page.locator('.t3plus-info-clock')).to_have_text('Now 11:00 AM')
    expect(page.locator('.t3plus-info-calendar header [data-info-day]')).to_have_count(2)
    expect(page.get_by_role('button', name='Next day', exact=True)).to_be_focused()
    page.screenshot(path=str(out / 'next-day.png'))
    page.get_by_role('button', name='Next day', exact=True).click()
    expect(page.locator('.t3plus-info-message')).to_have_text('No upcoming events for this day.')
    page.get_by_role('button', name='Previous day', exact=True).click()
    expect(page.locator('.t3plus-info-event')).to_have_text('Planning day')
    expect(page.locator('details')).to_have_count(0)
    assert page.locator('.t3plus-info-event-body').evaluate('el => getComputedStyle(el, "::before").backgroundColor') == 'rgb(142, 36, 170)'

    for mode in ['loading', 'empty', 'error', 'signin', 'stale']:
        page.evaluate('(mode) => { window.setTasks(mode); window.setCalendar(mode); }', mode)
        page.wait_for_timeout(50)
        page.screenshot(path=str(out / f'{mode}.png'))
        if mode == 'signin':
            expect(page.get_by_text('Sign in with passkey', exact=True)).to_have_count(2)
        if mode == 'stale':
            expect(page.locator('.t3plus-info-clock')).to_contain_text('Stale')
            expect(page.get_by_role('checkbox')).to_have_count(16)
    page.evaluate('window.setTasks("ready"); window.setCalendar("ready")')
    page.get_by_role('button', name='Refresh tasks', exact=True).click()
    page.wait_for_timeout(50)

    geometry = []
    for width, height in [(360, 680), (280, 440), (240, 320)]:
        page.set_viewport_size({'width': width + 40, 'height': height + 64})
        page.locator('#fixture').evaluate('(el, size) => {el.style.width=size[0]+"px";el.style.height=size[1]+"px"}', [width, height])
        metrics = page.locator('#fixture').evaluate('''el => {
          const list = el.querySelector('.t3plus-tasks-list');
          return {width:el.clientWidth, scrollWidth:el.scrollWidth, listHeight:list.clientHeight,
            listScrollHeight:list.scrollHeight, listWidth:list.clientWidth, listScrollWidth:list.scrollWidth};
        }''')
        assert metrics['scrollWidth'] <= metrics['width'], metrics
        assert metrics['listScrollWidth'] <= metrics['listWidth'], metrics
        assert metrics['listHeight'] >= 48, metrics
        page.locator('.t3plus-tasks-list').focus()
        page.keyboard.press('End')
        page.wait_for_timeout(400)
        assert page.locator('.t3plus-tasks-list').evaluate('el => el.scrollTop') > 0
        page.locator('.t3plus-tasks-list').evaluate('el => el.scrollTop = 0')
        page.locator('#fixture').evaluate('el => el.scrollTop = 0')
        page.locator('.t3plus-tasks-list').blur()
        page.wait_for_timeout(150)
        page.screenshot(path=str(out / f'{width}x{height}.png'))
        if height == 320:
            page.get_by_role('checkbox').first.scroll_into_view_if_needed()
            expect(page.get_by_role('checkbox').first).to_be_in_viewport()
            page.screenshot(path=str(out / 'short-scrolled.png'))
        geometry.append(metrics)

    page.set_viewport_size({'width': 440, 'height': 780})
    page.locator('#fixture').evaluate('el => {el.style.width="360px";el.style.height="680px";el.scrollTop=0}')
    page.evaluate('''() => { for (const [key,value] of Object.entries({background:'#ffffff',foreground:'#27272a','muted-foreground':'#71717a',border:'#e4e4e7',accent:'#f4f4f5',ring:'#52525b',destructive:'#b91c1c',secondary:'#f4f4f5'})) document.documentElement.style.setProperty('--'+key,value); document.documentElement.style.colorScheme='light'; }''')
    page.screenshot(path=str(out / 'light.png'))
    page.emulate_media(forced_colors='active', reduced_motion='reduce')
    expect(page.get_by_role('checkbox').first).to_be_visible()
    page.screenshot(path=str(out / 'forced-colors.png'))
    # Reduced motion: a short fade, no slide or collapse.
    page.get_by_role('checkbox').first.click()
    assert page.locator('.t3plus-tasks-list > [data-exit]').first.get_attribute('data-exit-phase') == 'fade'
    page.evaluate('window.finish()')
    page.wait_for_timeout(300)
    expect(page.locator('.t3plus-tasks-list > [data-exit]')).to_have_count(0)
    assert not errors, errors
    (out / 'results.json').write_text(json.dumps({'fixture': True, 'checks': 'keyboard, category, check-off rollback, undo, tomorrow, dismiss, MyCourses lock, date ranges, done view, day navigation, states, scrolling, constrained widths, forced colors, reduced motion', 'geometry': geometry, 'errors': errors}, indent=2))
    browser.close()
print('Synthetic widget browser checks passed; screenshots in harness/out/assistant-widgets')
