import { useNavigate, useParams } from 'react-router';
import { DocumentBrowser } from '../documents-browser.tsx';
import { PageHead } from '../ui.tsx';

export default function Documents() {
  const { id } = useParams(),
    nav = useNavigate();
  return (
    <>
      <PageHead
        title="Documents"
        sub="Every file, in the folder it is kept in. Drag files and folders to rearrange them"
      />
      <DocumentBrowser
        at={id ?? 'all'}
        onAt={(p) => void nav(p === 'all' ? '/documents' : `/documents/${p}`)}
        hint="Drop files here, or on a folder"
      />
    </>
  );
}
