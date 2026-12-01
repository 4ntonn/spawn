import type { ButtonHTMLAttributes, HTMLAttributes, LabelHTMLAttributes } from 'react';
export function Button({ variant='outline', className='', type='button', ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & {variant?: 'outline' | 'ghost'}) {
  return <button type={type} className={'button '+variant+' '+className} {...rest}/>;
}
export function Field(props: HTMLAttributes<HTMLDivElement>) {return <div {...props} className={'field '+(props.className??'')}/>;}
export function FieldLabel(props: LabelHTMLAttributes<HTMLLabelElement>) {return <label {...props}/>;}
