const $ = id => document.getElementById(id);
const status = $('gallery-status');
const picture = location.pathname.split('/')[2];
const imagePath = id => `/api/pictures/${id}.png`;
const untitled = 'Untitled picture';

if (picture) {
  function showName(name) {
    $('gallery-title').textContent = name;
    document.title = `${name} | Santa’s Sketchbook`;
  }
  showName(untitled);
  fetch(`/api/pictures/${picture}`).then(response => response.ok ? response.json() : null)
    .then(data => { if (data?.name) showName(data.name); }).catch(() => {});
  $('gallery-picture').hidden = false;
  status.textContent = 'Loading picture…';
  const image = $('saved-image');
  image.addEventListener('load', () => {
    status.hidden = true;
    image.hidden = false;
    $('download-saved').hidden = false;
  });
  image.addEventListener('error', () => { status.textContent = 'This picture is unavailable.'; });
  $('download-saved').href = image.src = imagePath(picture);
} else {
  const grid = $('gallery-grid');
  const more = $('gallery-more');
  let after;
  async function loadPictures() {
    more.disabled = true;
    more.textContent = 'Show more pictures';
    try {
      const response = await fetch(after ? `/api/pictures?after=${after}` : '/api/pictures');
      if (!response.ok) throw new Error('Gallery unavailable');
      const { pictures, names, next } = await response.json();
      for (const id of pictures) {
        const item = document.createElement('li');
        const link = document.createElement('a');
        link.href = `/pictures/${id}`;
        const image = document.createElement('img');
        image.alt = '';
        image.loading = 'lazy';
        image.width = 360;
        image.height = 240;
        image.src = imagePath(id);
        const name = document.createElement('span');
        name.className = 'gallery-name';
        name.textContent = names?.[id] ?? untitled;
        link.append(image, name);
        item.append(link);
        grid.append(item);
      }
      after = next;
      grid.hidden = !grid.children.length;
      status.textContent = grid.hidden ? 'Saved pictures will appear here.' : '';
      more.hidden = !after;
    } catch {
      status.textContent = 'The gallery couldn’t load.';
      more.hidden = false;
      more.textContent = 'Try again';
    } finally {
      more.disabled = false;
    }
  }
  more.addEventListener('click', loadPictures);
  loadPictures();
}
